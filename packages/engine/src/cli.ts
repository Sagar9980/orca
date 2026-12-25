import { randomUUID } from "node:crypto";
import path from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import Anthropic from "@anthropic-ai/sdk";
import { Command } from "@langchain/langgraph";
import { replay, type RunEvent } from "@orca/shared";
import { fakeClient } from "./fakeClient.js";
import { BrowserSession } from "./browser.js";
import { checkClaudeLogin } from "./claudeCode.js";
import { DEFAULT_MODEL, modelInfo } from "./models.js";
import { startRun } from "./run.js";
import { buildWorker, type ApprovalAnswer, type ApprovalRequest, type WorkerEvent } from "./worker.js";
import { closeWorkspace, fixtureRepo, openWorkspace } from "./workspace.js";

// Run one worker on its own branch of a project, print every step, and ask y/n when the gate needs a human.
// The project must be in a git repo; with no project given, it runs on the built-in test project.
// --team runs a Planner, Builder, Tester and Reviewer instead (orchestrator.ts), printed from its RunEvents, and --fake
// gives the team the scripted fake model, for free. --runner claude-code runs the team on the user's own Claude Code
// login (`claude auth login`) instead of an API key; Claude Code picks the model, and the budget isn't enforced.
// Usage: pnpm --filter @orca/engine fix [project folder] [task] [--model claude-opus-5-5] [--budget 0.25] [--turns 30]
//        [--team] [--fake] [--runner claude-code] [--browser]
// --browser gives the worker a web browser (contexts/computer-control.md); it needs Google Chrome.

const here = path.dirname(fileURLToPath(import.meta.url));
// pnpm passes a literal "--" through to the script, which would turn every flag after it into a positional.
const argv = process.argv.slice(2).filter((arg, i) => !(i === 0 && arg === "--"));
const { positionals, values } = parseArgs({
  args: argv,
  allowPositionals: true,
  options: {
    model: { type: "string", default: DEFAULT_MODEL },
    budget: { type: "string", default: "0.25" },
    turns: { type: "string", default: "30" },
    team: { type: "boolean", default: false },
    fake: { type: "boolean", default: false },
    runner: { type: "string", default: "loop" },
    browser: { type: "boolean", default: false },
  },
});
const source = path.resolve(positionals[0] ?? path.join(here, "../fixtures/buggy-project"));
const task = positionals[1] ?? "The tests fail. Fix the bugs so `npm test` passes.";
const model = values.model;
const maxUsd = Number(values.budget);
const maxTurns = Number(values.turns);

// A NaN budget or turn cap makes every limit check false, so the run would ignore it. Refuse before anything starts.
if (!Number.isFinite(maxUsd) || maxUsd <= 0) {
  console.error(`--budget must be a positive number of US dollars, such as 0.25 (got "${values.budget}").`);
  process.exit(1);
}
if (!Number.isInteger(maxTurns) || maxTurns <= 0) {
  console.error(`--turns must be a positive whole number, such as 30 (got "${values.turns}").`);
  process.exit(1);
}

const runner = values.runner;
if (runner !== "loop" && runner !== "claude-code") {
  console.error(`--runner must be loop or claude-code (got "${runner}").`);
  process.exit(1);
}
if (runner === "claude-code" && !values.team) {
  console.error("--runner claude-code works with --team.");
  process.exit(1);
}
if (runner === "claude-code" && values.fake) {
  console.error("--fake runs the scripted model; leave out --runner claude-code.");
  process.exit(1);
}

let provider: ReturnType<typeof modelInfo>["provider"];
try {
  provider = modelInfo(model).provider;
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}
if (values.browser && runner === "claude-code") {
  console.error("--browser needs a model on an API key for now; it doesn't work with --runner claude-code yet.");
  process.exit(1);
}
const keyName = provider === "grok" ? "GROK_API_KEY" : provider === "openai" ? "OPENAI_API_KEY" : "ANTHROPIC_API_KEY";
if (runner === "loop" && !values.fake && !process.env[keyName]) {
  console.error(`Set ${keyName} in packages/engine/.env (see .env.example).`);
  process.exit(1);
}

// The built-in test project isn't a repo of its own, so it gets a throwaway one and runs like a real project.
const project = positionals[0] ? source : await fixtureRepo(source);
const runId = randomUUID().slice(0, 8);
if (values.team) {
  await runTeamHere();
  process.exit();
}
if (values.fake) {
  console.error("--fake works with --team; a single worker run needs a real model.");
  process.exit(1);
}
const ws = await openWorkspace(project, runId);
console.log(`Working on branch ${ws.branch} of ${ws.repo}\n  in ${ws.root}`);
console.log(`  ${model}, budget $${maxUsd}, up to ${maxTurns} turns\n`);
if (ws.dirty)
  console.log("  Note: the repo has uncommitted changes. They stay untouched and aren't part of this run.\n");

const browser = values.browser ? new BrowserSession({ askSignIn }) : undefined;
const worker = buildWorker({ root: ws.root, model, maxTurns, maxUsd, apiKey: process.env[keyName], browser });
const thread = { configurable: { thread_id: runId } };
const rl = createInterface({ input: process.stdin, output: process.stdout });

// Each pass runs until the graph finishes or pauses at the gate; a pause is answered here and resumed.
let summary = "Stopped: crashed";
try {
  let input: Parameters<typeof worker.stream>[0] = { messages: [{ role: "user", content: task }] };
  while (true) {
    const stream = await worker.stream(input, { ...thread, streamMode: "custom", recursionLimit: maxTurns * 3 + 5 });
    for await (const event of stream) print(event as WorkerEvent);

    const snapshot = await worker.getState(thread);
    const pending = snapshot.tasks.flatMap((t) => t.interrupts);
    if (!pending.length) break;
    input = new Command({ resume: await askHuman(pending[0].value as ApprovalRequest) });
  }

  const { usage, turns, stopReason, limit, spentUsd } = (await worker.getState(thread)).values;
  summary = `Stopped: ${limit ? `${limit} limit` : stopReason} after ${turns} turns, $${spentUsd.toFixed(4)} on ${model}`;
  console.log(`\n\n${summary}`);
  console.log(
    `Tokens: ${usage.input} in, ${usage.cacheRead} cache read, ${usage.cacheWrite} cache write, ${usage.output} out`,
  );
} catch (err) {
  // Retryable API errors (429, 5xx, network) were already retried by the SDK; what reaches here won't fix itself.
  if (!(err instanceof Anthropic.APIError)) throw err;
  summary = `Stopped: API error ${err.status ?? ""}`.trim();
  if (err instanceof Anthropic.AuthenticationError)
    console.error("\n\nThe API key was rejected. Check packages/engine/.env.");
  else if (err instanceof Anthropic.RateLimitError)
    console.error("\n\nStill rate limited after retries. Try again later.");
  else console.error(`\n\nThe API returned an error: ${err.message}`);
  process.exitCode = 1;
} finally {
  rl.close();
  await browser?.close();
  // Even a crashed or stopped run keeps its changes on the branch, so nothing the agent did is lost.
  const firstLine = `Orca: ${task.split("\n")[0]}`.slice(0, 72);
  const { committed } = await closeWorkspace(ws, `${firstLine}\n\n${summary}`);
  console.log(
    committed
      ? `Changes are on branch ${ws.branch}. Review with:\n  git -C "${ws.repo}" diff HEAD...${ws.branch}`
      : "No changes, so no branch was kept.",
  );
}

async function askHuman(request: ApprovalRequest): Promise<ApprovalAnswer> {
  const answers: ApprovalAnswer = {};
  for (const call of request.calls) {
    console.log(`\n? ${call.name} ${JSON.stringify(call.input)}\n  (${call.reason})`);
    const reply = await rl.question("  Allow? [y/N] ").catch(() => "");
    answers[call.id] = /^y(es)?$/i.test(reply.trim());
  }
  return answers;
}

async function askSignIn(site: string): Promise<boolean> {
  const reply = await rl.question(`\n? Sign in to ${site} in Orca's Chrome window. Signed in? [y/N] `).catch(() => "");
  return /^y(es)?$/i.test(reply.trim());
}

function print(event: WorkerEvent) {
  switch (event.kind) {
    case "text":
      process.stdout.write(event.text);
      break;
    case "gate":
      console.log(
        `\n→ ${event.name} ${JSON.stringify(event.input)}${event.verdict === "deny" ? `\n  ⛔ ${event.reason}` : ""}`,
      );
      break;
    case "tool_result": {
      const lines = event.content.trimEnd().split("\n");
      const shown = lines.slice(0, 12).map((l) => `  │ ${l}`);
      if (lines.length > 12) shown.push(`  │ … ${lines.length - 12} more lines`);
      console.log(`${event.isError ? "  ✗ error" : "  ✓"}\n${shown.join("\n")}`);
      break;
    }
    case "turn":
      console.log(
        `\n[turn ${event.turn} · ${event.stopReason} · cache read ${event.usage.cacheRead} · $${event.spentUsd.toFixed(4)}]`,
      );
      break;
    case "limit":
      console.log(`\n■ Stopping: ${event.detail}`);
      break;
    case "stopped":
      console.log(`\n■ ${event.detail}`);
      break;
  }
}

/** A team run through `startRun`, printed from its RunEvents, with approvals and decisions asked here. */
async function runTeamHere() {
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  const events: RunEvent[] = [];
  const names = new Map<string, string>();
  const name = (id: string) => names.get(id) ?? names.get(id.split(".")[0]!) ?? id;
  let lastActivity = "";
  /** readline answers one question at a time, so each waits for the one before it. */
  let questions = Promise.resolve();

  if (runner === "claude-code") {
    const login = await checkClaudeLogin();
    if (!login.signedIn) {
      console.error(login.detail ?? "Claude Code is not signed in. Run `claude auth login` in a terminal.");
      process.exitCode = 1;
      rl.close();
      return;
    }
    console.log(`Claude Code, signed in${login.plan ? ` on the ${login.plan} plan` : ""}`);
  }
  const using =
    runner === "claude-code"
      ? "Claude Code, no dollar budget"
      : `${values.fake ? "fake model" : model}, budget $${maxUsd}`;
  console.log(`Team run on ${project}\n  ${using}\n`);
  const handle = startRun({
    runId,
    title: task,
    project,
    model,
    maxUsd,
    maxTurns,
    team: true,
    browser: values.browser,
    ...(runner === "claude-code"
      ? { runner }
      : values.fake
        ? { client: fakeClient({ delayMs: 50 }) }
        : { apiKey: process.env[keyName] }),
    onEvent(event) {
      events.push(event);
      switch (event.type) {
        case "run.updated":
          if (event.patch.workBranch) console.log(`Working on branch ${event.patch.workBranch}`);
          break;
        case "run.plan_updated": {
          const active = event.plan.find((s) => s.status === "active");
          if (active) console.log(`\n── ${active.label} ──`);
          break;
        }
        case "agent.spawned":
          names.set(event.agent.id, event.agent.name);
          console.log(`▶ ${event.agent.name}: ${event.agent.mission}`);
          break;
        case "agent.updated":
          if (event.patch.status === "done" || event.patch.status === "issue")
            console.log(`${event.patch.status === "done" ? "✓" : "✗"} ${name(event.agentId)}: ${event.patch.summary}`);
          else if (!event.patch.status && event.patch.summary)
            console.log(`  ${name(event.agentId)}: ${event.patch.summary}`);
          break;
        case "subagent.updated":
          if (event.patch.state === "working" && event.patch.activity && event.patch.activity !== lastActivity) {
            lastActivity = event.patch.activity;
            console.log(`  · ${event.patch.activity}`);
          }
          break;
        case "message.sent": {
          const { from, kind, text } = event.message;
          // Prompts are long and repeat the plan; the agents' replies and Orca's notes are what's worth reading.
          if (kind === "prompt" || kind === "question" || from === "human") break;
          const who = from === "orchestrator" ? "Orca" : name(from);
          const shown = (text.length > 600 ? `${text.slice(0, 600)}…` : text).replace(/\n/g, "\n    ");
          console.log(kind === "issue" ? `  ⚠ ${who}: ${shown}` : `  ${who}: ${shown}`);
          break;
        }
        case "human.requested": {
          const { id, type, prompt, options, recommended } = event.request;
          questions = questions.then(async () => {
            let response: string;
            if (type === "decision") {
              const choices = options?.length ? ` [${options.join(" / ")}]` : "";
              const reply = await rl
                .question(`\n? ${prompt}${choices} (${recommended ?? "no default"}) `)
                .catch(() => "");
              response = reply.trim() || recommended || "";
            } else {
              const reply = await rl.question(`\n? ${prompt}\n  Allow? [y/N] `).catch(() => "");
              response = /^y(es)?$/i.test(reply.trim()) ? "Approved" : "Declined";
            }
            handle.send({ type: "human.respond", runId, requestId: id, response });
          });
          break;
        }
        case "run.finished":
          console.log(`\n${event.status === "done" ? "Done" : "Failed"}: ${event.summary}`);
          break;
      }
    },
  });
  await handle.done;
  await questions;
  rl.close();
  const state = replay(events)!;
  // Claude Code doesn't report spend through the run; on a Claude plan nothing is billed per token.
  if (runner === "loop") console.log(`Spent $${state.run.budget.spentUsd.toFixed(4)} of $${maxUsd}.`);
  if (state.run.workBranch)
    console.log(
      `Changes are on branch ${state.run.workBranch}. Review with:\n  git -C "${project}" log -p HEAD..${state.run.workBranch}`,
    );
  if (state.run.status !== "done") process.exitCode = 1;
}
