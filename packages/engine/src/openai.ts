import type Anthropic from "@anthropic-ai/sdk";
import type { Usage } from "./models.js";
import { resultParts, toolDefinitions } from "./tools.js";

// The OpenAI worker call, on the Responses API. The rest of the loop stores Anthropic-shaped messages, so this file
// translates them into Responses input items and the reply back into the same blocks.
//
// Requests are stateless (`store: false`): nothing about the user's code is kept on OpenAI's side for later turns.
// Reasoning still carries over between tool turns, because each reasoning item comes back with its encrypted content
// and is sent again on the next request. The loop keeps it as a `redacted_thinking` block, whose `data` holds the
// item as JSON; an OpenAI run never calls the Anthropic API, so the block only ever goes back to OpenAI.

const ENDPOINT = "https://api.openai.com/v1/responses";
/** One response, so a single turn can't run away. Reasoning tokens count against this too. */
const MAX_OUTPUT_TOKENS = 32_000;
/** Reasoning models can think for minutes before the first token, as with Grok. */
const REQUEST_TIMEOUT_MS = 900_000;

/**
 * A request OpenAI couldn't answer, after retries. Same contract as `Anthropic.APIError` for callers that fail one
 * task and carry on: `auth` marks a rejected key, which fails every request the same way.
 */
export class OpenAIApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly auth = false,
  ) {
    super(message);
    this.name = "OpenAIApiError";
  }
}

export type OpenAIStop = "end_turn" | "tool_use" | "max_tokens" | "refusal";

export interface OpenAICompletion {
  content: Anthropic.Beta.BetaContentBlockParam[];
  stopReason: OpenAIStop;
  usage: Usage;
  /** Why the model refused, when `stopReason` is "refusal". */
  refusal?: string;
}

/** What the worker calls. Tests pass a scripted one; a real run uses `openaiClient`. */
export interface OpenAIClient {
  complete(input: {
    model: string;
    system: string;
    messages: Anthropic.Beta.BetaMessageParam[];
    /** What the model may call. The project tools when left out. */
    tools?: Anthropic.Beta.BetaTool[];
    onText: (text: string) => void;
    /** How hard the model reasons. Medium when left out. */
    effort?: "low" | "medium" | "high";
    /** One worker's conversation, so OpenAI routes its turns to the same cache. */
    cacheKey?: string;
  }): Promise<OpenAICompletion>;
}

interface ReasoningItem {
  type: "reasoning";
  id?: string;
  summary?: unknown[];
  encrypted_content?: string | null;
}

type OutputPart = { type: "input_text"; text: string } | { type: "input_image"; image_url: string };

type InputItem =
  | { role: "user" | "assistant"; content: string }
  | { type: "function_call"; call_id: string; name: string; arguments: string }
  | { type: "function_call_output"; call_id: string; output: string | OutputPart[] }
  | ReasoningItem;

/** Responses function tools, from the same definitions the Anthropic worker sends. Flat, unlike chat completions. */
export function openaiTools(tools: Anthropic.Beta.BetaTool[] = toolDefinitions) {
  return tools.map((tool) => {
    const parameters = { ...(tool.input_schema as Record<string, unknown>) };
    delete parameters.$schema;
    // Strict mode would require every property and no optional fields, which the tool schemas don't follow.
    return {
      type: "function" as const,
      name: tool.name,
      description: tool.description ?? "",
      parameters,
      strict: false,
    };
  });
}

/** The loop's Anthropic-shaped history, as Responses input items, in order. System goes in `instructions`. */
export function toResponsesInput(
  messages: Anthropic.Beta.BetaMessageParam[],
): InputItem[] {
  const out: InputItem[] = [];
  for (const message of messages) {
    const role = message.role === "assistant" ? "assistant" : "user";
    if (typeof message.content === "string") {
      out.push({ role, content: message.content });
      continue;
    }
    const blocks =
      (message.content as Anthropic.Beta.BetaContentBlockParam[] | undefined) ??
      [];
    // Consecutive text blocks become one message; anything else between them starts a new one.
    let text = "";
    const flush = () => {
      if (text) out.push({ role, content: text });
      text = "";
    };
    for (const block of blocks) {
      if (block.type === "text") {
        text += block.text;
        continue;
      }
      flush();
      if (block.type === "redacted_thinking" && role === "assistant") {
        const item = reasoningItem(block.data);
        if (item) out.push(item);
      } else if (block.type === "tool_use") {
        out.push({
          type: "function_call",
          call_id: block.id,
          name: block.name,
          arguments: JSON.stringify(block.input ?? {}),
        });
      } else if (block.type === "tool_result") {
        const { text: result, images } = resultParts(block.content);
        out.push({
          type: "function_call_output",
          call_id: block.tool_use_id,
          output: images.length
            ? [
                { type: "input_text", text: result },
                ...images.map((image_url) => ({ type: "input_image" as const, image_url })),
              ]
            : result,
        });
      }
    }
    flush();
  }
  return out;
}

/** A stored reasoning item, or null for a block that isn't one (so it is left out rather than sent broken). */
function reasoningItem(data: string): ReasoningItem | null {
  try {
    const item = JSON.parse(data) as ReasoningItem;
    return item?.type === "reasoning" ? item : null;
  } catch {
    return null;
  }
}

/** The final `response` object of a stream, as far as the loop needs it. */
interface ResponseBody {
  status?: string;
  incomplete_details?: { reason?: string } | null;
  error?: { message?: string } | null;
  output?: OutputItem[];
  usage?: {
    input_tokens?: number;
    output_tokens?: number;
    input_tokens_details?: { cached_tokens?: number };
  };
}

type OutputItem =
  | (ReasoningItem & { status?: string })
  | {
      type: "message";
      content?: { type: string; text?: string; refusal?: string }[];
    }
  | {
      type: "function_call";
      call_id?: string;
      id?: string;
      name?: string;
      arguments?: string;
    }
  | { type: string };

/** Turns a finished response into the loop's blocks. Throws for one that didn't finish. */
export function openaiCompletion(response: ResponseBody): OpenAICompletion {
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  let refusal = "";
  for (const [index, item] of (response.output ?? []).entries()) {
    if (item.type === "reasoning") {
      const { type, id, summary, encrypted_content } = item as ReasoningItem;
      // Without its encrypted content the item can't be sent back on a stateless request, so it is dropped.
      if (encrypted_content) {
        content.push({
          type: "redacted_thinking",
          data: JSON.stringify({
            type,
            id,
            summary: summary ?? [],
            encrypted_content,
          }),
        });
      }
    } else if (item.type === "message") {
      for (const part of (
        item as {
          content?: { type: string; text?: string; refusal?: string }[];
        }
      ).content ?? []) {
        if (part.type === "output_text" && part.text)
          content.push({ type: "text", text: part.text });
        if (part.type === "refusal" && part.refusal) refusal += part.refusal;
      }
    } else if (item.type === "function_call") {
      const call = item as {
        call_id?: string;
        id?: string;
        name?: string;
        arguments?: string;
      };
      if (!call.name) continue;
      let input: unknown = {};
      if (call.arguments) {
        try {
          input = JSON.parse(call.arguments) as unknown;
        } catch {
          input = { _raw: call.arguments };
        }
      }
      content.push({
        type: "tool_use",
        id: call.call_id || call.id || `call_${index}`,
        name: call.name,
        input,
      });
    }
  }

  const usage = toUsage(response.usage);
  if (!usage)
    throw new OpenAIApiError(
      "OpenAI didn't report token usage, so the run can't be budgeted.",
    );
  const toolUse = content.some((block) => block.type === "tool_use");
  let stopReason: OpenAIStop;
  if (response.status === "completed") {
    stopReason =
      refusal && !toolUse ? "refusal" : toolUse ? "tool_use" : "end_turn";
  } else if (response.status === "incomplete") {
    const reason = response.incomplete_details?.reason;
    if (reason === "max_output_tokens") stopReason = "max_tokens";
    else if (reason === "content_filter") stopReason = "refusal";
    else
      throw new OpenAIApiError(
        `OpenAI's reply ended early (${reason ?? "no reason given"}). Try again.`,
      );
  } else {
    throw new OpenAIApiError(
      response.error?.message ||
        `OpenAI's reply ended early (status: ${response.status ?? "none"}). Try again.`,
    );
  }
  return { content, stopReason, usage, ...(refusal ? { refusal } : {}) };
}

/** `output_tokens` already includes reasoning tokens, which are billed at the output rate. */
function toUsage(usage: ResponseBody["usage"]): Usage | null {
  if (!usage || typeof usage.input_tokens !== "number") return null;
  const cached = usage.input_tokens_details?.cached_tokens ?? 0;
  return {
    input: Math.max(0, usage.input_tokens - cached),
    output: usage.output_tokens ?? 0,
    cacheRead: cached,
    cacheWrite: 0,
  };
}

/** The real client. The key is the user's; it is sent only as the Authorization header. */
export function openaiClient({
  apiKey,
  maxRetries = 2,
}: { apiKey?: string; maxRetries?: number } = {}): OpenAIClient {
  const key = apiKey || process.env.OPENAI_API_KEY;
  return {
    async complete({ model, system, messages, tools, onText, effort = "medium", cacheKey }) {
      if (!key)
        throw new Error(
          "Set OPENAI_API_KEY, or add an OpenAI key in Account settings.",
        );
      const body = JSON.stringify({
        model,
        instructions: system,
        input: toResponsesInput(messages),
        tools: openaiTools(tools),
        tool_choice: "auto",
        max_output_tokens: MAX_OUTPUT_TOKENS,
        // Set on purpose rather than left to each model's default. Medium is a fair trade of speed for a tool loop.
        reasoning: { effort },
        ...(cacheKey ? { prompt_cache_key: cacheKey } : {}),
        store: false,
        include: ["reasoning.encrypted_content"],
        stream: true,
      });
      try {
        const res = await post(body, key, maxRetries);
        return openaiCompletion(await readStream(res, onText));
      } catch (err) {
        // The abort covers the stream too, so it usually fires here, while the body is still arriving.
        if (isTimeout(err))
          throw new OpenAIApiError(
            "OpenAI was still thinking when the request timed out. Try again.",
          );
        throw err;
      }
    },
  };
}

async function post(
  body: string,
  key: string,
  maxRetries: number,
): Promise<Response> {
  let last = "Couldn't reach OpenAI. Check your connection and try again.";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${key}`,
          "Content-Type": "application/json",
        },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (isTimeout(err))
        throw new OpenAIApiError(
          "OpenAI was still thinking when the request timed out. Try again.",
        );
      if (attempt === maxRetries) throw new OpenAIApiError(last);
      await wait(attempt);
      continue;
    }
    if (res.ok) return res;
    const detail = await errorMessage(res);
    if (res.status === 401 || res.status === 403)
      throw new OpenAIApiError(
        "OpenAI didn't accept that key.",
        res.status,
        true,
      );
    last = `OpenAI couldn't answer (HTTP ${res.status})${detail ? `: ${detail}` : "."}`;
    const retry = res.status === 408 || res.status === 429 || res.status >= 500;
    if (!retry || attempt === maxRetries)
      throw new OpenAIApiError(last, res.status);
    await wait(attempt);
  }
  throw new OpenAIApiError(last);
}

/** OpenAI's own error message, so a bad model id or parameter says what is wrong. It never contains the key. */
async function errorMessage(res: Response): Promise<string> {
  try {
    const body = (await res.json()) as { error?: { message?: unknown } };
    return typeof body.error?.message === "string"
      ? body.error.message.slice(0, 300)
      : "";
  } catch {
    return "";
  }
}

/** Streams text deltas to `onText` and returns the final response from the last event. */
async function readStream(
  res: Response,
  onText: (text: string) => void,
): Promise<ResponseBody> {
  const reader = res.body?.getReader();
  if (!reader) throw new OpenAIApiError("OpenAI returned an empty response.");
  const decoder = new TextDecoder();
  let buf = "";
  for (;;) {
    const { done, value } = await reader.read();
    buf += decoder.decode(value, { stream: !done });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      let event: {
        type?: string;
        delta?: unknown;
        response?: ResponseBody;
        message?: unknown;
      };
      try {
        event = JSON.parse(trimmed.slice(5).trim()) as typeof event;
      } catch {
        continue; // A keepalive or [DONE]. Complete lines are parsed; a split line stays in buf.
      }
      if (
        event.type === "response.output_text.delta" &&
        typeof event.delta === "string"
      )
        onText(event.delta);
      else if (
        event.type === "response.completed" ||
        event.type === "response.incomplete" ||
        event.type === "response.failed"
      ) {
        await reader.cancel();
        return event.response ?? {};
      } else if (event.type === "error") {
        await reader.cancel();
        throw new OpenAIApiError(
          `OpenAI stopped the reply: ${typeof event.message === "string" ? event.message : "unknown error"}`,
        );
      }
    }
    if (done) break;
  }
  throw new OpenAIApiError(
    "OpenAI's reply ended early (the stream closed before it finished). Try again.",
  );
}

const wait = (attempt: number) =>
  new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));

function isTimeout(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "TimeoutError" || err.name === "AbortError")
  );
}
