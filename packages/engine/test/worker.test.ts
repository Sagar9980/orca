import fs from "node:fs/promises";
import path from "node:path";
import { Command } from "@langchain/langgraph";
import { beforeAll, describe, expect, it } from "vitest";
import type { GrokClient } from "../src/grok.js";
import type { OpenAIClient } from "../src/openai.js";
import { ROSTER } from "../src/roster.js";
import { buildWorker, type WorkerEvent } from "../src/worker.js";
import { endTurn, exists, scriptedClient, testRepo, toolTurn, usage } from "./helpers.js";

let root: string;
beforeAll(async () => {
  root = await testRepo();
});

let threads = 0;

/** Runs a worker on scripted replies until it finishes or pauses at the gate. */
async function run(reply: (n: number) => unknown, options: Partial<Parameters<typeof buildWorker>[0]> = {}) {
  const worker = buildWorker({ root, client: scriptedClient(reply), ...options });
  const thread = { configurable: { thread_id: `w${++threads}` } };
  const events: WorkerEvent[] = [];
  const pass = async (input: Parameters<typeof worker.stream>[0]) => {
    const stream = await worker.stream(input, { ...thread, streamMode: "custom", recursionLimit: 200 });
    for await (const event of stream) events.push(event as WorkerEvent);
    const snapshot = await worker.getState(thread);
    return { state: snapshot.values, interrupts: snapshot.tasks.flatMap((t) => t.interrupts) };
  };
  const first = await pass({ messages: [{ role: "user", content: "go" }] });
  return { ...first, events, resume: (answers: Record<string, boolean>) => pass(new Command({ resume: answers })) };
}

describe("request settings", () => {
  async function firstRequest(model: string, effort?: "medium") {
    let sent: Record<string, unknown> = {};
    const client = scriptedClient(
      () => endTurn(),
      (params) => (sent = params as Record<string, unknown>),
    );
    const worker = buildWorker({ root, client, model, ...(effort ? { effort } : {}) });
    await worker.invoke(
      { messages: [{ role: "user", content: "go" }] },
      { configurable: { thread_id: `r${++threads}` } },
    );
    return sent;
  }

  it("clears old tool results and sends the role's effort, with fallbacks only where the model takes them", async () => {
    const haiku = await firstRequest("claude-haiku-5-5", "medium");
    expect(haiku).toMatchObject({
      output_config: { effort: "medium" },
      context_management: { edits: [{ type: "clear_tool_uses_20250919" }] },
      betas: ["context-management-2025-06-27"],
    });
    expect(haiku).not.toHaveProperty("fallbacks");

    const opus = await firstRequest("claude-opus-5-5");
    expect(opus).toMatchObject({
      output_config: { effort: "high" },
      betas: ["context-management-2025-06-27", "server-side-fallback-2026-07-01"],
      fallbacks: "default",
    });
  });

  it("clears tool results in steps, so the cached prompt stays the same between clears", async () => {
    const cleared: number[] = [];
    const client = scriptedClient(
      (n) => (n <= 16 ? toolTurn("list_files", { path: ".", depth: n }) : endTurn()),
      (params) => {
        const { context_management } = params as { context_management: { edits: { keep: { value: number } }[] } };
        cleared.push(Math.max(0, cleared.length - context_management.edits[0]!.keep.value));
      },
    );
    await buildWorker({ root, client, maxUsd: 100 }).invoke(
      { messages: [{ role: "user", content: "go" }] },
      { configurable: { thread_id: `r${++threads}` }, recursionLimit: 100 },
    );
    // One entry per request, which had 0, 1, 2 ... 16 tool results in its history.
    expect(cleared).toEqual([0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 5, 5, 5, 5, 5, 10, 10]);
  });
});

describe("gate", () => {
  it("pauses for asked calls, runs only what was approved, and emits each call once", async () => {
    const calls = [
      { type: "tool_use", id: "read", name: "read_file", input: { path: "package.json" } },
      { type: "tool_use", id: "test", name: "run_command", input: { command: "git stash list; echo tests ran" } },
      { type: "tool_use", id: "push", name: "run_command", input: { command: "git push" } },
      {
        type: "tool_use",
        id: "create",
        name: "edit_file",
        input: { path: ".env", old_string: "", new_string: "x" },
      },
    ];
    const r = await run((n) => (n === 1 ? { stop_reason: "tool_use", usage, content: calls } : endTurn()));

    expect(r.interrupts[0].value).toMatchObject({ calls: [{ id: "test" }, { id: "create" }] });
    expect(r.events.filter((e) => e.kind === "gate")).toHaveLength(0);

    const done = await r.resume({ test: true, create: false });
    const gates = r.events.filter((e) => e.kind === "gate");
    expect(gates.map((e) => [e.id, e.verdict])).toEqual([
      ["read", "allow"],
      ["test", "allow"],
      ["push", "deny"],
      ["create", "deny"],
    ]);
    const results = Object.fromEntries(
      r.events.flatMap((e) => (e.kind === "tool_result" ? [[e.id, e]] : [])),
    ) as Record<string, Extract<WorkerEvent, { kind: "tool_result" }>>;
    expect(results.test.content).toContain("tests ran");
    expect(results.push.isError).toBe(true);
    expect(results.create.content).toBe("Denied by the human.");
    expect(await exists(path.join(root, "evil.js"))).toBe(false);
    expect(done.state.stopReason).toBe("end_turn");
  });
});

describe("limits", () => {
  it("stops at the budget", async () => {
    // Opus prices, so a few scripted turns add up past a tiny budget.
    const r = await run(() => toolTurn("read_file", { path: "package.json" }), {
      model: "claude-opus-5-5",
      maxUsd: 0.0001,
    });
    expect(r.state.limit).toBe("budget");
    expect(r.state.turns).toBe(1);
  });

  it("stops at the turn cap", async () => {
    const r = await run((n) => toolTurn("read_file", { path: n % 2 ? "package.json" : "src/cart.js" }), {
      maxTurns: 4,
    });
    expect(r.state).toMatchObject({ limit: "turns", turns: 4 });
  });

  it("refuses invalid limits", () => {
    expect(() => buildWorker({ root, maxUsd: NaN })).toThrow(/maxUsd/);
    expect(() => buildWorker({ root, maxTurns: 2.5 })).toThrow(/maxTurns/);
    expect(() => buildWorker({ root, model: "gpt-5" })).toThrow();
  });
});

describe("recovery", () => {
  it("stops as stuck when the same calls repeat three turns in a row", async () => {
    const r = await run(() => toolTurn("read_file", { path: "package.json" }));
    expect(r.state).toMatchObject({ limit: "stuck", turns: 3 });
  });

  it("stops as stuck after three rounds where every call failed", async () => {
    const r = await run((n) => toolTurn("read_file", { path: `missing-${n}.js` }));
    expect(r.state).toMatchObject({ limit: "stuck", turns: 3 });
  });

  it("a successful call resets the failure count", async () => {
    const r = await run((n) => toolTurn("read_file", { path: n % 2 ? `missing-${n}.js` : "package.json" }), {
      maxTurns: 8,
    });
    expect(r.state.limit).toBe("turns");
  });

  it("stops on a refusal and reports why", async () => {
    const r = await run(() => ({
      stop_reason: "refusal",
      usage,
      stop_details: { type: "refusal", category: "cyber", explanation: "test refusal" },
      content: [],
    }));
    expect(r.state.stopReason).toBe("refusal");
    expect(r.events).toContainEqual(
      expect.objectContaining({ kind: "stopped", detail: expect.stringContaining("test refusal") }),
    );
  });

  it("doesn't run a tool call cut off by max_tokens", async () => {
    const r = await run(() => ({
      stop_reason: "max_tokens",
      usage,
      content: [{ type: "tool_use", id: "x", name: "edit_file", input: { path: "cut.js", old_string: "" } }],
    }));
    expect(r.state.stopReason).toBe("max_tokens");
    expect(r.events.some((e) => e.kind === "tool_result")).toBe(false);
    expect(await fs.readdir(root)).not.toContain("cut.js");
  });

  it("runs a priced Grok model through the same tools, and budgets it at Grok rates", async () => {
    const small = { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 };
    let turn = 0;
    const grok: GrokClient = {
      async complete({ messages, onText }) {
        turn++;
        if (turn === 1) {
          return {
            content: [{ type: "tool_use", id: "r", name: "read_file", input: { path: "package.json" } }],
            stopReason: "tool_use",
            usage: small,
          };
        }
        const last = messages[messages.length - 1];
        expect(last?.role).toBe("user");
        expect(JSON.stringify(last?.content)).toContain("tool_result");
        onText("Done.");
        return { content: [{ type: "text", text: "Done." }], stopReason: "end_turn", usage: small };
      },
    };
    const r = await run(() => endTurn(), { model: "grok-4.7", grok });
    expect(r.events).toContainEqual(expect.objectContaining({ kind: "text", text: "Done." }));
    expect(r.events).toContainEqual(expect.objectContaining({ kind: "tool_result", id: "r", isError: false }));
    expect(r.state.stopReason).toBe("end_turn");

    // 200k uncached input tokens at $2 / million is $0.40, over a $0.10 cap.
    const priced: GrokClient = {
      async complete() {
        return {
          content: [{ type: "tool_use", id: "r", name: "read_file", input: { path: "package.json" } }],
          stopReason: "tool_use",
          usage: { input: 200_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };
    const over = await run(() => endTurn(), { model: "grok-4.7", grok: priced, maxUsd: 0.1 });
    expect(over.state.limit).toBe("budget");
    expect(over.events.some((e) => e.kind === "tool_result")).toBe(false);
  });

  it("runs a priced OpenAI model through the same tools, and stops it at its budget", async () => {
    let turn = 0;
    const openai: OpenAIClient = {
      async complete({ messages }) {
        turn++;
        if (turn === 1) {
          return {
            content: [
              { type: "redacted_thinking", data: '{"type":"reasoning","encrypted_content":"enc"}' },
              { type: "tool_use", id: "r", name: "read_file", input: { path: "package.json" } },
            ],
            stopReason: "tool_use",
            usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
          };
        }
        // The reasoning goes back with the next request, unchanged.
        expect(JSON.stringify(messages)).toContain("redacted_thinking");
        return {
          content: [{ type: "text", text: "Done." }],
          stopReason: "end_turn",
          usage: { input: 100, output: 10, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };
    const r = await run(() => endTurn(), { model: "gpt-6.2-sol", openai });
    expect(r.events).toContainEqual(expect.objectContaining({ kind: "tool_result", id: "r", isError: false }));
    expect(r.state.stopReason).toBe("end_turn");

    // 100k uncached input tokens at $2 / million is $0.20, over a $0.10 cap.
    const priced: OpenAIClient = {
      async complete() {
        return {
          content: [{ type: "tool_use", id: "r", name: "read_file", input: { path: "package.json" } }],
          stopReason: "tool_use",
          usage: { input: 100_000, output: 0, cacheRead: 0, cacheWrite: 0 },
        };
      },
    };
    const over = await run(() => endTurn(), { model: "gpt-6.2-sol", openai: priced, maxUsd: 0.1 });
    expect(over.state.limit).toBe("budget");
  });

  it("enforces a role's policy: the Tester can't edit the code it checks", async () => {
    const before = await fs.readFile(path.join(root, "src/cart.js"), "utf8");
    const r = await run(
      (n) =>
        n === 1
          ? toolTurn("edit_file", { path: "src/cart.js", old_string: "a", new_string: "b" })
          : endTurn("Reported."),
      { policy: ROSTER.tester.policy, instructions: ROSTER.tester.prompt },
    );
    expect(r.events).toContainEqual(expect.objectContaining({ kind: "gate", verdict: "deny" }));
    expect(r.events).toContainEqual(expect.objectContaining({ kind: "tool_result", isError: true }));
    expect(await fs.readFile(path.join(root, "src/cart.js"), "utf8")).toBe(before);
  });

  it("sends tool errors back to the model so it can recover", async () => {
    const r = await run((n) => (n === 1 ? toolTurn("read_file", { path: "missing.js" }) : endTurn("Recovered.")));
    expect(r.state.stopReason).toBe("end_turn");
    expect(r.events).toContainEqual(expect.objectContaining({ kind: "tool_result", isError: true }));
  });
});
