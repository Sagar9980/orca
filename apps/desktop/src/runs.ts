import { app, shell } from "electron";
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { BranchChanges, ClientCommand, LandAction, RunEvent } from "@orca/shared" with {
  "resolution-mode": "import",
};
import type { ClaudeLogin, RunHandle } from "@orca/engine" with { "resolution-mode": "import" };
import { activeChoice, apiKey } from "./apiKey";
import { isDirectory } from "./folders";

// Runs the agent engine in the main process, next to the project folders. The page only starts runs, sends
// commands and receives events; the API key never leaves this process (and run_command strips it too).

/** Runs started in this app session, by run id. Kept after they finish so a reopened page can replay them. */
const runs = new Map<string, RunHandle>();
/** Runs from `runs` that have finished. */
const finished = new Set<string>();
/** Events added to a finished run in this app session, such as merging its branch. */
const after = new Map<string, RunEvent[]>();

/** Set ORCA_FAKE_MODEL=1 to try runs with scripted model replies, for free. */
const FAKE_MODEL = process.env.ORCA_FAKE_MODEL === "1";

// This package is CommonJS and the engine is ESM, so it is loaded with import().
const engine = () => import("@orca/engine");

/** In development keys can also come from packages/engine/.env, like the CLI; a key saved in Account wins. */
export function loadDevKey() {
  const file = path.join(__dirname, "../../../packages/engine/.env");
  // loadEnvFile leaves variables that are already set, so a shell key still wins over the file.
  // Load whenever any provider key is missing; skipping the file once Anthropic is set would drop the others.
  const missing = !process.env.ANTHROPIC_API_KEY || !process.env.GROK_API_KEY || !process.env.OPENAI_API_KEY;
  if (missing && existsSync(file)) process.loadEnvFile(file);
}

/**
 * Whether Claude Code on this computer is signed in, checked fresh each time since the user can sign in or out in a
 * terminal at any moment. Starts Claude Code without a prompt, so it costs nothing.
 */
export async function claudeLogin(): Promise<ClaudeLogin> {
  return (await engine()).checkClaudeLogin();
}

interface StartInput {
  runId: string;
  title: string;
  folder: string;
  branch: string;
  budgetUsd: number;
  /** false: work live in the folder on its current branch instead of in a worktree. */
  worktree: boolean;
  /** true: a Planner, Builder, Tester and Reviewer instead of a single Builder. */
  team: boolean;
  /** Claude Code's model and effort, when the run uses Claude Code. Its defaults when left out. */
  claudeModel?: string;
  effort?: string;
}

const EFFORT_LEVELS = ["low", "medium", "high", "xhigh", "max"];

function parseStart(input: unknown): StartInput {
  const i = (input ?? {}) as Record<string, unknown>;
  const ok =
    typeof i.runId === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/.test(i.runId) &&
    typeof i.title === "string" &&
    i.title.trim().length > 0 &&
    i.title.length <= 4000 &&
    typeof i.folder === "string" &&
    path.isAbsolute(i.folder) &&
    typeof i.branch === "string" &&
    typeof i.budgetUsd === "number" &&
    Number.isFinite(i.budgetUsd) &&
    i.budgetUsd > 0 &&
    i.budgetUsd <= 100 &&
    (i.worktree === undefined || typeof i.worktree === "boolean") &&
    (i.team === undefined || typeof i.team === "boolean") &&
    (i.claudeModel === undefined || (typeof i.claudeModel === "string" && /^[\w.:[\]-]{1,80}$/.test(i.claudeModel))) &&
    (i.effort === undefined || EFFORT_LEVELS.includes(i.effort as string));
  if (!ok) throw new Error("Invalid run.");
  return { ...(i as unknown as StartInput), worktree: i.worktree !== false, team: i.team === true };
}

/** The run's events so far, or none if it hasn't started in this app session. */
// Every run's events are also appended to a file in the app's data folder, so a run that finished before the app
// restarted still opens as it ended instead of offering to start again. They stay on this computer, like the code.
const runsDir = () => path.join(app.getPath("userData"), "runs");
const runFile = (runId: string) => path.join(runsDir(), `${runId}.jsonl`);

function saveEvent(event: RunEvent) {
  try {
    mkdirSync(runsDir(), { recursive: true });
    appendFileSync(runFile(event.runId), JSON.stringify(event) + "\n", { mode: 0o600 });
  } catch {
    // The run goes on; only reopening it after a restart would miss this event.
  }
}

/**
 * The events that end a run the app quit or crashed during: open questions are closed, agents stop, and the run is
 * marked failed with where its changes are. Without them the page would still offer approvals nobody can receive.
 */
function closeOut(
  events: RunEvent[],
  runId: string,
  lastSeq: number,
  summary = `Orca closed while this run was going. Any changes it made are on branch orca/run-${runId}.`,
): RunEvent[] {
  let seq = lastSeq;
  const at = new Date().toISOString();
  const base = () => ({ runId, seq: ++seq, at });
  const closed = new Set(
    events.flatMap((e) => (e.type === "human.responded" || e.type === "human.cancelled" ? [e.requestId] : [])),
  );
  const out: RunEvent[] = [];
  for (const e of events) {
    if (e.type === "human.requested" && !closed.has(e.request.id))
      out.push({ type: "human.cancelled", ...base(), requestId: e.request.id });
  }
  for (const e of events) {
    if (e.type === "subagent.spawned")
      out.push({
        type: "subagent.updated",
        ...base(),
        subAgentId: e.subAgent.id,
        patch: { state: "issue", activity: "Stopped", waitingOn: null },
      });
    if (e.type === "agent.spawned")
      out.push({ type: "agent.updated", ...base(), agentId: e.agent.id, patch: { status: "issue", summary } });
  }
  out.push({ type: "run.finished", ...base(), status: "failed", summary });
  return out;
}

/** A line that has the shape of one of this run's events. */
function isEvent(value: unknown, runId: string): value is RunEvent {
  const v = value as Partial<RunEvent> | null;
  return (
    typeof v === "object" && v !== null && typeof v.type === "string" && v.runId === runId && typeof v.seq === "number"
  );
}

/** A merge, push or discard of a finished run's branch, recorded after its run.finished (see landRun). */
function isLanding(e: RunEvent): boolean {
  const landed = e.type === "run.updated" ? e.patch.landed : undefined;
  return (
    typeof landed === "object" &&
    landed !== null &&
    (landed.action === "merge" || landed.action === "push" || landed.action === "discard") &&
    typeof landed.note === "string"
  );
}

/** Whether a saved run ended: it closes with run.finished, followed only by landings of its branch. */
function ended(events: RunEvent[]): boolean {
  for (let i = events.length - 1; i >= 0; i--) {
    if (events[i]!.type === "run.finished") return true;
    if (!isLanding(events[i]!)) return false;
  }
  return false;
}

/**
 * A run whose saved history can't be read at all. It is shown as failed, never as unstarted, so it can't be started
 * a second time; its work, if any, is still on its branch.
 */
function unreadable(runId: string, why: string): RunEvent[] {
  const at = new Date().toISOString();
  const summary = `${why} It won't run again; any changes it made are on branch orca/run-${runId}.`;
  return [
    {
      type: "run.started",
      runId,
      seq: 1,
      at,
      run: {
        id: runId,
        title: "Saved run",
        status: "failed",
        plan: [],
        budget: { limitUsd: 0, spentUsd: 0 },
        startedAt: at,
      },
    },
    { type: "run.finished", runId, seq: 2, at, status: "failed", summary },
  ];
}

/**
 * A saved run, or none when it has no log because it never started. A log damaged partway (usually the last line,
 * half written when the app crashed) keeps every event before the damage, and a run that never finished is reported
 * as stopped. A damaged file is kept beside the repaired one as <id>.jsonl.damaged.
 */
function savedEvents(runId: string): RunEvent[] {
  let text: string;
  try {
    text = readFileSync(runFile(runId), "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    console.warn(`Orca: can't read the saved run ${runId}:`, err);
    return unreadable(runId, "Orca couldn't read this run's saved history.");
  }

  const events: RunEvent[] = [];
  let damagedAt = 0;
  const lines = text.split("\n");
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i]) continue;
    let value: unknown;
    try {
      value = JSON.parse(lines[i]!);
    } catch {
      value = null;
    }
    if (!isEvent(value, runId)) {
      damagedAt = i + 1;
      break;
    }
    events.push(value);
  }
  // Without its first event the page can't rebuild the run, so nothing before the damage is usable either.
  if (events.length && events[0]!.type !== "run.started") {
    damagedAt ||= 1;
    events.length = 0;
  }
  if (damagedAt)
    console.warn(`Orca: the saved run ${runId} is damaged at line ${damagedAt}; keeping what came before.`);
  // An empty log still means the run started, so it is never treated as unstarted.
  if (!events.length) return unreadable(runId, "This run's saved history is damaged.");

  const last = events[events.length - 1]!;
  const ending = ended(events)
    ? []
    : closeOut(
        events,
        runId,
        last.seq,
        damagedAt
          ? `Orca closed while this run was going, and the end of its saved history was damaged. Any changes it made are on branch orca/run-${runId}.`
          : undefined,
      );
  events.push(...ending);
  if (damagedAt) {
    // Rewrite the log from what was kept, so the damage is repaired once and the next read is clean.
    try {
      renameSync(runFile(runId), `${runFile(runId)}.damaged`);
      writeFileSync(runFile(runId), events.map((e) => JSON.stringify(e) + "\n").join(""), { mode: 0o600 });
    } catch (err) {
      console.warn(`Orca: couldn't repair the saved run ${runId}:`, err);
    }
  } else ending.forEach(saveEvent);
  return events;
}

export function attachRun(runId: unknown): RunEvent[] {
  if (typeof runId !== "string" || !/^[A-Za-z0-9_-]{1,64}$/.test(runId)) return [];
  const live = runs.get(runId);
  return live ? [...live.events(), ...(after.get(runId) ?? [])] : savedEvents(runId);
}

/** Starts a run unless it is already going; returns its events so far either way. */
export async function startRun(input: unknown, broadcast: (event: RunEvent) => void): Promise<RunEvent[]> {
  const { runId, title, folder, branch, budgetUsd, worktree, team, claudeModel, effort } = parseStart(input);
  const existing = runs.get(runId);
  if (existing) return existing.events();
  // A run from before a restart is shown as it ended, never started a second time.
  const saved = savedEvents(runId);
  if (saved.length) return saved;
  if (!(await isDirectory(folder))) throw new Error("The project folder isn't on this computer.");
  // A model picked in the composer is called with that provider's key. Otherwise Claude Code comes first, and
  // Orca's own loop on the Anthropic key is the fallback.
  const choice = FAKE_MODEL ? null : await activeChoice();
  const signedIn = !FAKE_MODEL && !choice && (await claudeLogin()).signedIn;
  const { fakeClient, startRun, MODELS } = await engine();
  let api: { apiKey: string; model?: string } | undefined;
  if (choice) {
    if (!(choice.model in MODELS)) {
      throw new Error(
        `Orca can't run ${choice.model} yet. Pick ${Object.keys(MODELS).join(", ")}, or choose Claude Code.`,
      );
    }
    const key = await apiKey(choice.provider);
    if (!key) throw new Error("Add an API key for that model in Account settings.");
    api = { apiKey: key, model: choice.model };
  } else {
    const key = await apiKey("anthropic");
    if (!FAKE_MODEL && !signedIn && !key) {
      throw new Error("Sign in to Claude Code (`claude auth login`) or add an Anthropic API key in Account settings.");
    }
    if (!signedIn && key) api = { apiKey: key };
  }

  const handle = startRun({
    runId,
    title,
    project: folder,
    branch,
    maxUsd: budgetUsd,
    worktree,
    team,
    ...(FAKE_MODEL
      ? { client: fakeClient() }
      : api
        ? api
        : signedIn
          ? {
              runner: "claude-code" as const,
              ...(claudeModel ? { claudeModel } : {}),
              ...(effort ? { effort: effort as "low" | "medium" | "high" | "xhigh" | "max" } : {}),
            }
          : {}),
    onEvent: (event) => {
      saveEvent(event);
      broadcast(event);
    },
  });
  runs.set(runId, handle);
  void handle.done.then(() => finished.add(runId));
  return handle.events();
}

interface ReviewInput {
  runId: string;
  folder: string;
  /** The branch the run started from, which a merge or pull request goes into. */
  base: string;
}

function parseReview(input: unknown): ReviewInput & { branch: string } {
  const i = (input ?? {}) as Record<string, unknown>;
  const ok =
    typeof i.runId === "string" &&
    /^[A-Za-z0-9_-]{1,64}$/.test(i.runId) &&
    typeof i.folder === "string" &&
    path.isAbsolute(i.folder) &&
    typeof i.base === "string" &&
    i.base.length > 0 &&
    i.base.length <= 250;
  if (!ok) throw new Error("Invalid run.");
  const { runId, folder, base } = i as unknown as ReviewInput;
  return { runId, folder, base, branch: `orca/run-${runId}` };
}

/** The finished run's commits and diff. */
export async function runChanges(input: unknown): Promise<BranchChanges> {
  const { folder, branch, base } = parseReview(input);
  return (await engine()).branchChanges(folder, branch, base);
}

/**
 * Merges, pushes or discards a finished run's branch, and records it as one more event of the run, so it shows the
 * same after a restart. Pushing opens the pull request page in the browser.
 */
export function landRun(input: unknown, action: unknown, broadcast: (event: RunEvent) => void): Promise<void> {
  const review = parseReview(input);
  if (action !== "merge" && action !== "push" && action !== "discard") throw new Error("Unknown action.");
  // One landing at a time per run: each reads the events the previous one added, and git never runs twice at once.
  const next = (landing.get(review.runId) ?? Promise.resolve()).then(() => land(review, action, broadcast));
  const tail = next.catch(() => {});
  landing.set(review.runId, tail);
  void tail.then(() => {
    if (landing.get(review.runId) === tail) landing.delete(review.runId);
  });
  return next;
}

/** Landings in progress or queued, by run id. */
const landing = new Map<string, Promise<void>>();

async function land(
  { runId, folder, branch, base }: ReturnType<typeof parseReview>,
  action: LandAction,
  broadcast: (event: RunEvent) => void,
) {
  if (runs.has(runId) && !finished.has(runId)) throw new Error("The run is still going.");
  const events = attachRun(runId);
  const last = events[events.length - 1];
  if (!last || !events.some((e) => e.type === "run.finished")) throw new Error("The run hasn't finished.");

  const e = await engine();
  let landed: { action: LandAction; note: string; url?: string };
  if (action === "merge") landed = { action, note: await e.mergeBranch(folder, branch, base) };
  else if (action === "discard") landed = { action, note: await e.discardBranch(folder, branch) };
  else {
    const { note, url } = await e.pushBranch(folder, branch, base);
    landed = { action, note, ...(url ? { url } : {}) };
    if (url?.startsWith("https://")) void shell.openExternal(url);
  }
  const event: RunEvent = {
    type: "run.updated",
    runId,
    seq: last.seq + 1,
    at: new Date().toISOString(),
    patch: { landed, ...(action === "push" ? {} : { workBranch: null }) },
  };
  if (runs.has(runId)) after.set(runId, [...(after.get(runId) ?? []), event]);
  saveEvent(event);
  broadcast(event);
}

export function commandRun(command: unknown) {
  const c = (command ?? {}) as Partial<ClientCommand>;
  if (c.type !== "run.pause" && c.type !== "run.resume" && c.type !== "human.respond") return;
  if (typeof c.runId !== "string") return;
  if (c.type === "human.respond" && (typeof c.requestId !== "string" || typeof c.response !== "string")) return;
  runs.get(c.runId)?.send(c as ClientCommand);
}

/**
 * On quit: end every run at its next safe point, so its changes get committed to its branch. Gives up after
 * `waitMs`, since a model call in flight can take a while; the worktree is then left for `git worktree prune`.
 */
export async function stopAllRuns(waitMs = 10_000) {
  for (const run of runs.values()) run.stop();
  const all = Promise.all([...runs.values()].map((run) => run.done));
  await Promise.race([all, new Promise((resolve) => setTimeout(resolve, waitMs))]);
}
