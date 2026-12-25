import { afterEach, describe, expect, it } from "vitest";
import { assembleChat, GrokApiError, grokClient, grokCompletion, grokTools, toGrokMessages } from "../src/grok.js";
import { costUsd } from "../src/models.js";

describe("Grok message translation", () => {
  it("turns tool calls and results into chat-completions messages", () => {
    const messages = toGrokMessages([
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: [
          { type: "text", text: "Reading." },
          { type: "tool_use", id: "c1", name: "read_file", input: { path: "a.js" } },
        ],
      },
      {
        role: "user",
        content: [{ type: "tool_result", tool_use_id: "c1", content: "file text", is_error: false }],
      },
    ]);
    expect(messages).toEqual([
      { role: "user", content: "read it" },
      {
        role: "assistant",
        content: "Reading.",
        tool_calls: [{ id: "c1", type: "function", function: { name: "read_file", arguments: '{"path":"a.js"}' } }],
      },
      { role: "tool", tool_call_id: "c1", content: "file text" },
    ]);
  });

  it("shows a tool's pictures after all the results of the turn", () => {
    const source = { type: "base64" as const, media_type: "image/jpeg" as const, data: "AAAA" };
    const content = [{ type: "text" as const, text: "Screenshot." }, { type: "image" as const, source }];
    const messages = toGrokMessages([
      {
        role: "user",
        content: [
          { type: "tool_result", tool_use_id: "c1", content },
          { type: "tool_result", tool_use_id: "c2", content: "done" },
        ],
      },
    ]);
    expect(messages).toEqual([
      { role: "tool", tool_call_id: "c1", content: "Screenshot." },
      { role: "tool", tool_call_id: "c2", content: "done" },
      { role: "user", content: [{ type: "image_url", image_url: { url: "data:image/jpeg;base64,AAAA" } }] },
    ]);
  });

  it("drops an empty assistant turn, which the API would reject", () => {
    const messages = toGrokMessages([
      { role: "user", content: "go" },
      { role: "assistant", content: [] },
      { role: "user", content: "again" },
    ]);
    expect(messages).toEqual([
      { role: "user", content: "go" },
      { role: "user", content: "again" },
    ]);
  });

  it("budgets reasoning tokens as output, whether or not completion_tokens includes them", () => {
    const usage = (u: object) => assembleChat([{ choices: [], usage: u }]).usage;
    // Reported apart: total = prompt + completion + reasoning.
    expect(
      usage({ prompt_tokens: 32, completion_tokens: 9, total_tokens: 135, completion_tokens_details: { reasoning_tokens: 94 } }),
    ).toMatchObject({ input: 32, output: 103 });
    // Already inside completion_tokens: not counted twice.
    expect(
      usage({ prompt_tokens: 32, completion_tokens: 103, total_tokens: 135, completion_tokens_details: { reasoning_tokens: 94 } }),
    ).toMatchObject({ output: 103 });
    // No total: add them, so the budget errs high.
    expect(usage({ prompt_tokens: 32, completion_tokens: 9, completion_tokens_details: { reasoning_tokens: 94 } })).toMatchObject({
      output: 103,
    });
  });

  it("prices a short Grok prompt at the published rate, and a long one at the long-context rate", () => {
    const none = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 };
    expect(costUsd("grok-4.7", { ...none, input: 100_000 })).toBe(0.2);
    expect(costUsd("grok-4.7", { ...none, input: 250_000 })).toBe(1);
    expect(grokTools().some((tool) => tool.function.name === "read_file")).toBe(true);
    expect(grokTools()[0]?.function.parameters).not.toHaveProperty("$schema");
  });
});

describe("Grok chat completions", () => {
  const realFetch = globalThis.fetch;
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  it("streams text, parses a tool call, and sends the key only as a bearer token", async () => {
    const chunks = [
      { choices: [{ delta: { content: "Hi" } }] },
      {
        choices: [
          {
            delta: {
              tool_calls: [{ index: 0, id: "c1", function: { name: "read_file", arguments: '{"path":"a.js"}' } }],
            },
            finish_reason: "tool_calls",
          },
        ],
        usage: { prompt_tokens: 20, completion_tokens: 5, prompt_tokens_details: { cached_tokens: 4 } },
      },
    ];
    const body = chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n`).join("") + "data: [DONE]\n";
    let auth = "";
    let sent: { model?: string; messages?: { role: string }[] } = {};
    globalThis.fetch = (async (_url: string, init: RequestInit) => {
      auth = String((init.headers as Record<string, string>).Authorization);
      sent = JSON.parse(String(init.body)) as typeof sent;
      return new Response(body, { status: 200 });
    }) as typeof fetch;

    const texts: string[] = [];
    const turn = await grokClient({ apiKey: "test-key" }).complete({
      model: "grok-4.7",
      system: "Be brief.",
      messages: [{ role: "user", content: "go" }],
      onText: (text) => texts.push(text),
    });

    expect(auth).toBe("Bearer test-key");
    expect(sent.model).toBe("grok-4.7");
    expect(sent).toMatchObject({ reasoning_effort: "low" });
    expect(sent.messages?.[0]).toMatchObject({ role: "system", content: "Be brief." });
    expect(texts).toEqual(["Hi"]);
    expect(turn.stopReason).toBe("tool_use");
    expect(turn.content).toContainEqual({ type: "tool_use", id: "c1", name: "read_file", input: { path: "a.js" } });
    expect(turn.usage).toEqual({ input: 16, output: 5, cacheRead: 4, cacheWrite: 0 });
  });

  it("refuses a rejected key without retrying it", async () => {
    let calls = 0;
    globalThis.fetch = (async () => {
      calls++;
      return new Response("no", { status: 401 });
    }) as typeof fetch;
    await expect(
      grokClient({ apiKey: "nope", maxRetries: 2 }).complete({
        model: "grok-4.7",
        system: "",
        messages: [],
        onText: () => {},
      }),
    ).rejects.toMatchObject({ name: "GrokApiError", status: 401, auth: true });
    expect(calls).toBe(1);
  });

  it("maps a content filter to a refusal and a cut-off response to max_tokens", () => {
    const refusal = grokCompletion(assembleChat([{ choices: [{ finish_reason: "content_filter", message: {} }] }]));
    const cut = grokCompletion(assembleChat([{ choices: [{ finish_reason: "length", message: { content: "cut" } }] }]));
    expect(refusal.stopReason).toBe("refusal");
    expect(cut.stopReason).toBe("max_tokens");
  });

  it("rejects a reply that ended without a known finish reason", () => {
    const partial = assembleChat([{ choices: [{ delta: { content: "half a" } }] }]);
    expect(() => grokCompletion(partial)).toThrow(GrokApiError);
    const odd = assembleChat([{ choices: [{ finish_reason: "mystery", message: { content: "x" } }] }]);
    expect(() => grokCompletion(odd)).toThrow(/ended early/);
  });

  it("gives up on a server that keeps failing with an API error the eval can record", async () => {
    globalThis.fetch = (async () => new Response("busy", { status: 503 })) as typeof fetch;
    const err = await grokClient({ apiKey: "k", maxRetries: 0 })
      .complete({ model: "grok-4.7", system: "", messages: [], onText: () => {} })
      .catch((e: unknown) => e);
    expect(err).toBeInstanceOf(GrokApiError);
    expect(err).toMatchObject({ status: 503, auth: false });
  });
});
