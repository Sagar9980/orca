import { afterEach, describe, expect, it } from "vitest";
import { costUsd } from "../src/models.js";
import {
  OpenAIApiError,
  openaiClient,
  openaiCompletion,
  openaiTools,
  toResponsesInput,
} from "../src/openai.js";

const usage = {
  input_tokens: 20,
  output_tokens: 5,
  input_tokens_details: { cached_tokens: 4 },
};

describe("OpenAI message translation", () => {
  it("turns reasoning, tool calls and results into Responses input items, in order", () => {
    const reasoning = {
      type: "reasoning",
      id: "rs_1",
      summary: [],
      encrypted_content: "enc",
    };
    const items = toResponsesInput([
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: [
          { type: "redacted_thinking", data: JSON.stringify(reasoning) },
          { type: "text", text: "Reading." },
          {
            type: "tool_use",
            id: "c1",
            name: "read_file",
            input: { path: "a.js" },
          },
        ],
      },
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "c1",
            content: "file text",
            is_error: false,
          },
        ],
      },
    ]);
    expect(items).toEqual([
      { role: "user", content: "read it" },
      reasoning,
      { role: "assistant", content: "Reading." },
      {
        type: "function_call",
        call_id: "c1",
        name: "read_file",
        arguments: '{"path":"a.js"}',
      },
      { type: "function_call_output", call_id: "c1", output: "file text" },
    ]);
  });

  it("sends a tool's picture inside its result", () => {
    const source = { type: "base64" as const, media_type: "image/jpeg" as const, data: "AAAA" };
    const content = [{ type: "text" as const, text: "Screenshot." }, { type: "image" as const, source }];
    expect(
      toResponsesInput([{ role: "user", content: [{ type: "tool_result", tool_use_id: "c1", content }] }]),
    ).toEqual([
      {
        type: "function_call_output",
        call_id: "c1",
        output: [
          { type: "input_text", text: "Screenshot." },
          { type: "input_image", image_url: "data:image/jpeg;base64,AAAA" },
        ],
      },
    ]);
  });

  it("leaves out a stored block that isn't a reasoning item", () => {
    const items = toResponsesInput([
      {
        role: "assistant",
        content: [{ type: "redacted_thinking", data: "not json" }],
      },
    ]);
    expect(items).toEqual([]);
  });

  it("keeps a reasoning item with its encrypted content, so the next request can send it back", () => {
    const turn = openaiCompletion({
      status: "completed",
      output: [
        {
          type: "reasoning",
          id: "rs_1",
          summary: [],
          encrypted_content: "enc",
          status: "completed",
        },
        {
          type: "function_call",
          id: "fc_1",
          call_id: "c1",
          name: "read_file",
          arguments: '{"path":"a.js"}',
        },
      ],
      usage,
    });
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.content[0]).toEqual({
      type: "redacted_thinking",
      data: JSON.stringify({
        type: "reasoning",
        id: "rs_1",
        summary: [],
        encrypted_content: "enc",
      }),
    });
    expect(
      toResponsesInput([{ role: "assistant", content: turn.content }]),
    ).toEqual([
      { type: "reasoning", id: "rs_1", summary: [], encrypted_content: "enc" },
      {
        type: "function_call",
        call_id: "c1",
        name: "read_file",
        arguments: '{"path":"a.js"}',
      },
    ]);
  });

  it("prices cached input apart, and a long prompt at the long-context rate", () => {
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    expect(
      costUsd("gpt-6.2-sol", { ...none, input: 100_000, cacheRead: 100_000 }),
    ).toBeCloseTo(0.21);
    expect(costUsd("gpt-6.2-sol", { ...none, input: 300_000 })).toBeCloseTo(
      1.2,
    );
    expect(costUsd("gpt-5.4-mini", { ...none, input: 300_000 })).toBeCloseTo(
      0.225,
    );
    expect(
      openaiTools().find((tool) => tool.name === "read_file"),
    ).toMatchObject({ type: "function", strict: false });
    expect(openaiTools()[0]?.parameters).not.toHaveProperty("$schema");
  });
});

describe("OpenAI stop reasons", () => {
  it("maps a refusal, a cut-off reply and a content filter", () => {
    const refused = openaiCompletion({
      status: "completed",
      output: [
        {
          type: "message",
          content: [{ type: "refusal", refusal: "Can't help with that." }],
        },
      ],
      usage,
    });
    expect(refused).toMatchObject({
      stopReason: "refusal",
      refusal: "Can't help with that.",
    });
    const cut = openaiCompletion({
      status: "incomplete",
      incomplete_details: { reason: "max_output_tokens" },
      usage,
    });
    expect(cut.stopReason).toBe("max_tokens");
    const filtered = openaiCompletion({
      status: "incomplete",
      incomplete_details: { reason: "content_filter" },
      usage,
    });
    expect(filtered.stopReason).toBe("refusal");
  });

  it("rejects a failed reply, an unknown cut-off, and one with no usage", () => {
    expect(() =>
      openaiCompletion({
        status: "failed",
        error: { message: "server_error" },
        usage,
      }),
    ).toThrow(OpenAIApiError);
    expect(() =>
      openaiCompletion({
        status: "incomplete",
        incomplete_details: { reason: "steered" },
        usage,
      }),
    ).toThrow(/ended early/);
    expect(() => openaiCompletion({ status: "completed", output: [] })).toThrow(
      /usage/,
    );
  });
});

describe("OpenAI Responses client", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const sse = (events: object[]) =>
    events
      .map(
        (event) =>
          `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join("");

  it("streams text, parses a tool call, stays stateless, and sends the key only as a bearer token", async () => {
    const body = sse([
      { type: "response.created", response: { status: "in_progress" } },
      { type: "response.output_text.delta", delta: "Hi" },
      {
        type: "response.completed",
        response: {
          status: "completed",
          output: [
            { type: "message", content: [{ type: "output_text", text: "Hi" }] },
            {
              type: "function_call",
              call_id: "c1",
              name: "read_file",
              arguments: '{"path":"a.js"}',
            },
          ],
          usage,
        },
      },
    ]);
    let auth = "";
    let url = "";
    let sent: Record<string, unknown> = {};
    globalThis.fetch = (async (to: string, init: RequestInit) => {
      url = to;
      auth = String((init.headers as Record<string, string>).Authorization);
      sent = JSON.parse(String(init.body)) as typeof sent;
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const texts: string[] = [];
    const turn = await openaiClient({ apiKey: "test-key" }).complete({
      model: "gpt-6.2-sol",
      system: "Be brief.",
      messages: [{ role: "user", content: "go" }],
      onText: (text) => texts.push(text),
    });

    expect(url).toBe("https://api.openai.com/v1/responses");
    expect(auth).toBe("Bearer test-key");
    expect(sent).toMatchObject({
      model: "gpt-6.2-sol",
      instructions: "Be brief.",
      input: [{ role: "user", content: "go" }],
      store: false,
      include: ["reasoning.encrypted_content"],
      stream: true,
    });
    expect(texts).toEqual(["Hi"]);
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.content).toContainEqual({
      type: "tool_use",
      id: "c1",
      name: "read_file",
      input: { path: "a.js" },
    });
    expect(turn.usage).toEqual({
      input: 16,
      output: 5,
      cacheRead: 4,
      cacheWrite: 0,
    });
  });

  it("rejects a stream that closed before the response finished", async () => {
    globalThis.fetch = (async () =>
      new Response(
        sse([{ type: "response.output_text.delta", delta: "half a" }]),
        { status: 200 },
      )) as typeof fetch;
    await expect(
      openaiClient({ apiKey: "k" }).complete({
        model: "gpt-6.2-sol",
        system: "",
        messages: [],
        onText: () => {},
      }),
    ).rejects.toThrow(/ended early/);
  });

  it("refuses a rejected key without retrying it", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("no", { status: 401 });
    }) as typeof fetch;
    await expect(
      openaiClient({ apiKey: "nope", maxRetries: 2 }).complete({
        model: "gpt-6.2-sol",
        system: "",
        messages: [],
        onText: () => {},
      }),
    ).rejects.toMatchObject({
      name: "OpenAIApiError",
      status: 401,
      auth: true,
    });
    expect(calls).toBe(1);
  });

  it("gives up on a server that keeps failing, with OpenAI's own message", async () => {
    globalThis.fetch = (async () =>
      new Response(
        JSON.stringify({ error: { message: "The server is overloaded." } }),
        {
          status: 503,
        },
      )) as typeof fetch;
    const err = await openaiClient({ apiKey: "k", maxRetries: 0 })
      .complete({
        model: "gpt-6.2-sol",
        system: "",
        messages: [],
        onText: () => {},
      })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(OpenAIApiError);
    expect(err).toMatchObject({
      status: 503,
      auth: false,
      message: expect.stringContaining("overloaded"),
    });
  });
});
