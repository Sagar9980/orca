import type Anthropic from "@anthropic-ai/sdk";
import type { Usage } from "./models.js";
import { resultParts, toolDefinitions } from "./tools.js";

// The Grok worker call. xAI's chat completions API is OpenAI-shaped, so this file translates the Anthropic
// message list the rest of the loop already stores, and translates the reply back into the same blocks.

const ENDPOINT = "https://api.x.ai/v1/chat/completions";
/** One completion, so a single turn can't run away. Reasoning tokens count against this too. */
const MAX_TOKENS = 32_000;
/**
 * High reasoning effort on grok-4.7 can think for several minutes before the first token. xAI's own examples
 * wait 15 minutes. Two minutes was aborting live runs mid-thought.
 */
const REQUEST_TIMEOUT_MS = 900_000;

/**
 * A request Grok couldn't answer, after retries. Same contract as `Anthropic.APIError` for callers that fail one
 * task and carry on: `auth` marks a rejected key, which fails every request the same way.
 */
export class GrokApiError extends Error {
  constructor(
    message: string,
    readonly status?: number,
    readonly auth = false,
  ) {
    super(message);
    this.name = "GrokApiError";
  }
}

export type GrokStop = "end_turn" | "tool_use" | "max_tokens" | "refusal";

export interface GrokCompletion {
  content: Anthropic.Beta.BetaContentBlockParam[];
  stopReason: GrokStop;
  usage: Usage;
  /** Why the model refused, when `stopReason` is "refusal". */
  refusal?: string;
}

/** What the worker calls. Tests pass a scripted one; a real run uses `grokClient`. */
export interface GrokClient {
  complete(input: {
    model: string;
    system: string;
    messages: Anthropic.Beta.BetaMessageParam[];
    /** What the model may call. The project tools when left out. */
    tools?: Anthropic.Beta.BetaTool[];
    onText: (text: string) => void;
    /** Ignored: Grok's reasoning is set per model (`reasoningEffort`). */
    effort?: "low" | "medium" | "high";
    /** Ignored: Grok caches on its own. */
    cacheKey?: string;
  }): Promise<GrokCompletion>;
}

interface GrokToolCall {
  id: string;
  type: "function";
  function: { name: string; arguments: string };
}

type GrokPicture = { type: "image_url"; image_url: { url: string } };

type GrokMessage =
  | { role: "system" | "user" | "assistant"; content: string }
  | { role: "user"; content: GrokPicture[] }
  | { role: "assistant"; content: string | null; tool_calls?: GrokToolCall[] }
  | { role: "tool"; tool_call_id: string; content: string };

/** Chat-completions tools, from the same definitions the Anthropic worker sends. */
export function grokTools(tools: Anthropic.Beta.BetaTool[] = toolDefinitions) {
  return tools.map((tool) => {
    const parameters = { ...(tool.input_schema as Record<string, unknown>) };
    delete parameters.$schema;
    return {
      type: "function" as const,
      function: { name: tool.name, description: tool.description ?? "", parameters },
    };
  });
}

/** The loop's Anthropic-shaped history, as chat-completions messages. System is added by the caller. */
export function toGrokMessages(messages: Anthropic.Beta.BetaMessageParam[]): GrokMessage[] {
  const out: GrokMessage[] = [];
  for (const message of messages) {
    if (typeof message.content === "string") {
      out.push({ role: message.role === "assistant" ? "assistant" : "user", content: message.content });
      continue;
    }
    const blocks = message.content as Anthropic.Beta.BetaContentBlockParam[] | undefined;
    if (!blocks) continue;
    if (message.role === "assistant") {
      const text = blocks
        .filter((block): block is Anthropic.Beta.BetaTextBlockParam => block.type === "text")
        .map((block) => block.text)
        .join("");
      const calls = blocks.filter((block): block is Anthropic.Beta.BetaToolUseBlockParam => block.type === "tool_use");
      // An empty turn (say, after a content filter) would be `content: null` with no tool calls, which the API rejects.
      if (!text && !calls.length) continue;
      out.push({
        role: "assistant",
        content: text || null,
        ...(calls.length
          ? {
              tool_calls: calls.map((call) => ({
                id: call.id,
                type: "function" as const,
                function: { name: call.name, arguments: JSON.stringify(call.input ?? {}) },
              })),
            }
          : {}),
      });
      continue;
    }
    const text = blocks
      .filter((block): block is Anthropic.Beta.BetaTextBlockParam => block.type === "text")
      .map((block) => block.text)
      .join("");
    if (text) out.push({ role: "user", content: text });
    // A tool message only takes text, so a tool's pictures follow in a user message, after every result of the turn.
    const pictures: GrokPicture[] = [];
    for (const block of blocks) {
      if (block.type !== "tool_result") continue;
      const { text: content, images } = resultParts(block.content);
      out.push({ role: "tool", tool_call_id: block.tool_use_id, content });
      pictures.push(...images.map((url) => ({ type: "image_url" as const, image_url: { url } })));
    }
    if (pictures.length) out.push({ role: "user", content: pictures });
  }
  return out;
}

interface Assembled {
  text: string;
  calls: { id: string; name: string; arguments: string }[];
  finish: string | null;
  usage: Usage | null;
}

/** Fold streaming chunks, or one non-streaming body, into text, tool calls and usage. */
export function assembleChat(chunks: unknown[]): Assembled {
  let text = "";
  const calls: { id: string; name: string; arguments: string }[] = [];
  let finish: string | null = null;
  let usage: Usage | null = null;
  for (const chunk of chunks) {
    if (!chunk || typeof chunk !== "object") continue;
    const body = chunk as {
      choices?: { finish_reason?: string | null; delta?: ChatDelta; message?: ChatDelta }[];
      usage?: {
        prompt_tokens?: number;
        completion_tokens?: number;
        prompt_tokens_details?: { cached_tokens?: number };
        completion_tokens_details?: { reasoning_tokens?: number };
        total_tokens?: number;
      };
    };
    const choice = body.choices?.[0];
    const delta = choice?.delta ?? choice?.message;
    if (typeof delta?.content === "string") text += delta.content;
    for (const call of delta?.tool_calls ?? []) {
      const index = call.index ?? calls.length;
      const slot = (calls[index] ??= { id: "", name: "", arguments: "" });
      if (call.id) slot.id = call.id;
      if (call.function?.name) slot.name += call.function.name;
      if (call.function?.arguments) slot.arguments += call.function.arguments;
    }
    if (choice?.finish_reason) finish = choice.finish_reason;
    if (body.usage) {
      const cached = body.usage.prompt_tokens_details?.cached_tokens ?? 0;
      const prompt = body.usage.prompt_tokens ?? 0;
      // xAI bills reasoning tokens at the output rate but can report them outside completion_tokens. Everything
      // after the prompt in total_tokens is output either way; without a total, add them so the budget errs high.
      const completion = body.usage.completion_tokens ?? 0;
      const reasoning = body.usage.completion_tokens_details?.reasoning_tokens ?? 0;
      const total = body.usage.total_tokens;
      usage = {
        input: Math.max(0, prompt - cached),
        output: total !== undefined ? Math.max(completion, total - prompt) : completion + reasoning,
        cacheRead: cached,
        cacheWrite: 0,
      };
    }
  }
  return { text, calls, finish, usage };
}

interface ChatDelta {
  content?: string | null;
  tool_calls?: { index?: number; id?: string; function?: { name?: string; arguments?: string } }[];
}

/** Chat-completions finish reasons that mean the reply is complete. */
const FINISHED = new Set(["stop", "tool_calls", "function_call", "length", "content_filter"]);

export function grokCompletion(assembled: Assembled): GrokCompletion {
  const content: Anthropic.Beta.BetaContentBlockParam[] = [];
  if (assembled.text) content.push({ type: "text", text: assembled.text });
  for (const [index, call] of assembled.calls.entries()) {
    if (!call.name) continue;
    let input: unknown = {};
    if (call.arguments) {
      try {
        input = JSON.parse(call.arguments) as unknown;
      } catch {
        input = { _raw: call.arguments };
      }
    }
    content.push({ type: "tool_use", id: call.id || `call_${index}`, name: call.name, input });
  }
  const toolUse = content.some((block) => block.type === "tool_use");
  // A stream that closed without a known finish reason was cut off, so it can't count as a finished reply.
  if (!assembled.finish || !FINISHED.has(assembled.finish))
    throw new GrokApiError(`Grok's reply ended early (finish reason: ${assembled.finish ?? "none"}). Try again.`);
  const stopReason: GrokStop =
    assembled.finish === "length"
      ? "max_tokens"
      : assembled.finish === "content_filter"
        ? "refusal"
        : toolUse
          ? "tool_use"
          : "end_turn";
  return {
    content,
    stopReason,
    usage: assembled.usage ?? { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
  };
}

/** The real client. The key is the user's; it is sent only as the Authorization header. */
export function grokClient({ apiKey, maxRetries = 2 }: { apiKey?: string; maxRetries?: number } = {}): GrokClient {
  const key = apiKey || process.env.GROK_API_KEY;
  return {
    async complete({ model, system, messages, tools, onText }) {
      if (!key) throw new Error("Set GROK_API_KEY, or add a Grok key in Account settings.");
      const effort = reasoningEffort(model);
      const body = JSON.stringify({
        model,
        messages: [{ role: "system", content: system }, ...toGrokMessages(messages)],
        tools: grokTools(tools),
        tool_choice: "auto",
        max_tokens: MAX_TOKENS,
        // Default effort is "high", which is slow for a tool loop. "low" is the setting xAI suggests for that.
        ...(effort ? { reasoning_effort: effort } : {}),
        stream: true,
        stream_options: { include_usage: true },
      });
      try {
        const res = await post(body, key, maxRetries);
        const chunks = await readSse(res, onText);
        const assembled = assembleChat(chunks);
        if (!assembled.usage) throw new GrokApiError("Grok didn't report token usage, so the run can't be budgeted.");
        return grokCompletion(assembled);
      } catch (err) {
        // The abort covers the stream too, so it usually fires here, while the body is still arriving.
        if (isTimeout(err)) throw new GrokApiError("Grok was still thinking when the request timed out. Try again.");
        throw err;
      }
    },
  };
}

async function post(body: string, key: string, maxRetries: number): Promise<Response> {
  let last = "Couldn't reach Grok. Check your connection and try again.";
  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    let res: Response;
    try {
      res = await fetch(ENDPOINT, {
        method: "POST",
        headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
        body,
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
    } catch (err) {
      if (isTimeout(err)) throw new GrokApiError("Grok was still thinking when the request timed out. Try again.");
      if (attempt === maxRetries) throw new GrokApiError(last);
      await wait(attempt);
      continue;
    }
    if (res.ok) return res;
    await res.body?.cancel();
    if (res.status === 401 || res.status === 403) throw new GrokApiError("Grok didn't accept that key.", res.status, true);
    last = `Grok couldn't answer (HTTP ${res.status}).`;
    const retry = res.status === 408 || res.status === 429 || res.status >= 500;
    if (!retry || attempt === maxRetries) throw new GrokApiError(last, res.status);
    await wait(attempt);
  }
  throw new GrokApiError(last);
}

async function readSse(res: Response, onText: (text: string) => void): Promise<unknown[]> {
  const reader = res.body?.getReader();
  if (!reader) throw new Error("Grok returned an empty response.");
  const decoder = new TextDecoder();
  let buf = "";
  const chunks: unknown[] = [];
  for (;;) {
    const { done, value } = await reader.read();
    buf += decoder.decode(value, { stream: !done });
    const lines = buf.split("\n");
    buf = lines.pop() ?? "";
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed.startsWith("data:")) continue;
      const data = trimmed.slice(5).trim();
      if (data === "[DONE]") return chunks;
      try {
        const chunk = JSON.parse(data) as { choices?: { delta?: { content?: string } }[] };
        chunks.push(chunk);
        const text = chunk.choices?.[0]?.delta?.content;
        if (text) onText(text);
      } catch {
        // Ignore a keepalive. Complete lines are parsed; a split line stays in buf.
      }
    }
    if (done) break;
  }
  return chunks;
}

const wait = (attempt: number) => new Promise((resolve) => setTimeout(resolve, 250 * 2 ** attempt));

/** grok-4.7 and its siblings default to "high", which is too slow for a tool-calling loop. 4.20 has no such knob. */
function reasoningEffort(model: string): "low" | undefined {
  return /^grok-4\.(7|6|5|3)\b/.test(model) ? "low" : undefined;
}

function isTimeout(err: unknown): boolean {
  return err instanceof Error && (err.name === "TimeoutError" || err.name === "AbortError");
}
