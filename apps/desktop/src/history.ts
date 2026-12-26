import { app } from "electron";
import type { RunEvent, RunStatus } from "@orca/shared" with { "resolution-mode": "import" };
import { and, asc, eq, exists, ne, notInArray } from "drizzle-orm";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { db } from "./db";
import { run, runEvent } from "./schema";

// Every run's events are saved as they happen, so a run that finished before the app restarted still opens as it
// ended instead of offering to start again. They stay on this computer, like the code.

/** The run's new status, when the event changes it. */
function statusIn(event: RunEvent): RunStatus | undefined {
  if (event.type === "run.started") return event.run.status;
  if (event.type === "run.updated") return event.patch.status;
  if (event.type === "run.finished") return event.status;
  return undefined;
}

/** The status a run's events leave it in. */
const lastStatus = (events: RunEvent[]) => events.flatMap((e) => statusIn(e) ?? []).at(-1) ?? "failed";

/** Adds an event to its run's history, and keeps the status the run list shows in step with it. */
export function saveEvent(event: RunEvent) {
  try {
    // Both or neither: a crash between them would leave a finished run listed as running.
    db().transaction((tx) => {
      tx.insert(runEvent).values({ runId: event.runId, seq: event.seq, event }).run();
      const status = statusIn(event);
      if (status) tx.update(run).set({ status }).where(eq(run.id, event.runId)).run();
    });
  } catch (err) {
    // The run goes on; only reopening it after a restart would miss this event. Expected once its project is removed.
    console.warn(`Orca: couldn't save event ${event.seq} of run ${event.runId}:`, (err as Error).message);
  }
}

/** Corrects the status the run list shows when it isn't what the run's history says. */
function correctStatus(runId: string, status: RunStatus) {
  try {
    db()
      .update(run)
      .set({ status })
      .where(and(eq(run.id, runId), ne(run.status, status)))
      .run();
  } catch (err) {
    // The run still opens as it ended; only the list is wrong until the next try.
    console.warn(`Orca: couldn't correct the status of run ${runId}:`, (err as Error).message);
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
 * A saved run's events, or none when it never started. A run the app quit or crashed during is closed out first, so it
 * is reported as stopped. The run list's status is corrected if it says otherwise.
 */
export function savedEvents(runId: string): RunEvent[] {
  const events = db()
    .select({ event: runEvent.event })
    .from(runEvent)
    .where(eq(runEvent.runId, runId))
    .orderBy(asc(runEvent.seq))
    .all()
    .map((r) => r.event);
  if (!events.length) return [];
  // Without its first event the page can't rebuild the run.
  if (events[0]!.type !== "run.started") return unreadable(runId, "This run's saved history is damaged.");
  if (ended(events)) {
    correctStatus(runId, lastStatus(events));
    return events;
  }
  const ending = closeOut(events, runId, events[events.length - 1]!.seq);
  ending.forEach(saveEvent);
  return [...events, ...ending];
}

/** When the app opens: closes out runs it quit or crashed during, so the run list doesn't show them as running. */
export function closeOpenRuns() {
  const started = db().select().from(runEvent).where(eq(runEvent.runId, run.id));
  const open = db()
    .select({ id: run.id })
    .from(run)
    .where(and(notInArray(run.status, ["done", "failed"]), exists(started)))
    .all();
  for (const { id } of open) savedEvents(id);
}

/**
 * The events in an old log. One damaged partway (usually the last line, half written when the app crashed) keeps
 * every event before the damage, and a run that never finished is reported as stopped.
 */
function readLog(file: string, runId: string): RunEvent[] {
  let text: string;
  try {
    text = readFileSync(file, "utf8");
  } catch (err) {
    console.warn(`Orca: can't read the saved run ${runId}:`, err);
    return unreadable(runId, "Orca couldn't read this run's saved history.");
  }
  const events: RunEvent[] = [];
  let damaged = false;
  for (const line of text.split("\n").filter(Boolean)) {
    let value: unknown;
    try {
      value = JSON.parse(line);
    } catch {
      value = null;
    }
    if (!isEvent(value, runId)) {
      damaged = true;
      break;
    }
    events.push(value);
  }
  if (events[0]?.type !== "run.started") return unreadable(runId, "This run's saved history is damaged.");
  if (ended(events)) return events;
  const summary = damaged
    ? `Orca closed while this run was going, and the end of its saved history was damaged. Any changes it made are on branch orca/run-${runId}.`
    : undefined;
  return [...events, ...closeOut(events, runId, events[events.length - 1]!.seq, summary)];
}

function importLog(tx: Pick<ReturnType<typeof db>, "insert">, runId: string, events: RunEvent[]) {
  const first = events[0]!;
  if (first.type !== "run.started") return;
  tx.insert(run)
    .values({
      id: runId,
      title: first.run.title,
      status: lastStatus(events),
      branch: "main",
      budgetCents: Math.round(first.run.budget.limitUsd * 100),
      worktree: !events.some((e) => e.type === "run.updated" && e.patch.inPlace),
      team: events.some((e) => e.type === "agent.spawned" && e.agent.id === "planner"),
      createdAt: new Date(first.at),
    })
    .run();
  for (const event of events) {
    tx.insert(runEvent).values({ runId, seq: event.seq, event }).onConflictDoNothing().run();
  }
}

/** `PRAGMA user_version` once the old logs are in the database. */
const IMPORTED = 1;

/**
 * Brings in the runs/<runId>.jsonl files Orca kept before it had a database, once, and leaves the files as they are.
 * Their projects were on the server, so each run waits without one until its folder is added (adoptRuns).
 */
export function importOldRuns() {
  const { user_version } = db().$client.prepare("PRAGMA user_version").get() as { user_version: number };
  if (user_version >= IMPORTED) return;
  const dir = path.join(app.getPath("userData"), "runs");
  let files: string[] = [];
  try {
    files = readdirSync(dir);
  } catch {
    // No old runs.
  }
  db().transaction((tx) => {
    for (const file of files) {
      const runId = /^([A-Za-z0-9_-]{1,64})\.jsonl$/.exec(file)?.[1];
      if (!runId) continue;
      try {
        // Its own savepoint: a file that can't be used is skipped whole, without losing the others.
        tx.transaction((one) => importLog(one, runId, readLog(path.join(dir, file), runId)));
      } catch (err) {
        console.warn(`Orca: couldn't import the saved run ${runId}:`, err);
      }
    }
    db().$client.exec(`PRAGMA user_version = ${IMPORTED}`);
  });
}
