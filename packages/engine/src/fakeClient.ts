import type Anthropic from "@anthropic-ai/sdk";

// A stand-in for the Anthropic client that replays scripted turns, so the real graph, gate, approvals and UI can be
// tried without spending anything. It only implements the one call the worker makes. Each team role has its own
// script, picked by the role's prompt, and the turn is counted from the conversation so far, so a role that runs again
// in a fix round starts its script over.

interface FakeTurn {
  text: string;
  tool?: { name: string; input: Record<string, unknown> };
}

/**
 * Looks around, asks to run a command (git stash still needs a yes; ordinary commands don't), creates a file, then
 * finishes. Works on any project.
 */
const DEMO_TURNS: FakeTurn[] = [
  { text: "I'll look at the project first.", tool: { name: "list_files", input: { path: "." } } },
  { text: "Let me check for stashed work.", tool: { name: "run_command", input: { command: "git stash list" } } },
  {
    text: "I'll add a small note so the run leaves a change to review.",
    tool: {
      name: "edit_file",
      input: { path: "ORCA_DEMO.md", old_string: "", new_string: "Written by Orca's fake model.\n" },
    },
  },
  { text: "Done. I listed the files, checked git status and added ORCA_DEMO.md." },
];

/** The team's scripts: a plan with one question, a quick test, and a review that passes. */
const PLAN = {
  summary: "Add a short note to the project.",
  agents: [
    { role: "builder", mission: "Add ORCA_DEMO.md with a one-line note." },
    { role: "tester", mission: "Check that ORCA_DEMO.md is there." },
    { role: "reviewer", mission: "Check that the note is the only change." },
  ],
  criteria: [{ text: "ORCA_DEMO.md exists", command: "test -f ORCA_DEMO.md" }],
  questions: [
    { prompt: "Which language should the note be in?", options: ["English", "Spanish"], recommended: "English" },
  ],
};

const ROLE_TURNS: Record<string, FakeTurn[]> = {
  Planner: [
    { text: "I'll see what's in the project.", tool: { name: "list_files", input: { path: "." } } },
    { text: JSON.stringify(PLAN) },
  ],
  Tester: [
    {
      text: "I'll check the note is there.",
      tool: { name: "run_command", input: { command: "test -f ORCA_DEMO.md" } },
    },
    { text: "ORCA_DEMO.md is there; the check passes." },
  ],
  Reviewer: [
    { text: "I'll look at what changed.", tool: { name: "run_command", input: { command: "git log --oneline -3" } } },
    { text: "The note is added and nothing else changed.\nVerdict: pass" },
  ],
};

/** Which team role a request is for, from the role's line in the system prompt. Anything else is the Builder. */
function roleOf(system: unknown): string | undefined {
  return /You are the (Planner|Tester|Reviewer)\b/.exec(typeof system === "string" ? system : "")?.[1];
}

export function fakeClient({ turns = DEMO_TURNS, delayMs = 700 }: { turns?: FakeTurn[]; delayMs?: number } = {}) {
  const stream = (params: { system?: unknown; messages: { role: string }[] }) => {
    const script = ROLE_TURNS[roleOf(params.system) ?? ""] ?? turns;
    const n = params.messages.filter((m) => m.role === "assistant").length;
    const turn = script[Math.min(n, script.length - 1)]!;
    const onText: ((text: string) => void)[] = [];
    return {
      on(event: string, listener: (text: string) => void) {
        if (event === "text") onText.push(listener);
        return this;
      },
      async finalMessage() {
        await new Promise((resolve) => setTimeout(resolve, delayMs));
        for (const word of turn.text.split(/(?<= )/)) onText.forEach((l) => l(word));
        const content: unknown[] = [{ type: "text", text: turn.text }];
        if (turn.tool)
          content.push({ type: "tool_use", id: `fake_${Math.random().toString(36).slice(2)}`, ...turn.tool });
        return {
          content,
          stop_reason: turn.tool ? "tool_use" : "end_turn",
          usage: { input_tokens: 1500, output_tokens: 120, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
        };
      },
    };
  };
  return { beta: { messages: { stream } } } as unknown as Anthropic;
}
