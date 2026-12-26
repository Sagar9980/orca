import { beforeEach, describe, expect, it } from "vitest";
import { data } from "./data";
import type { LandAction, RunEvent } from "@orca/shared";
import { eq } from "drizzle-orm";
import fs from "node:fs";
import path from "node:path";
import { db } from "../src/db";
import { closeOpenRuns, importOldRuns, savedEvents, saveEvent } from "../src/history";
import { addProject, createRun, listProjects, removeProject } from "../src/projects";
import { run, runEvent } from "../src/schema";
import { attachRun, startRun } from "../src/runs";

// Reopening saved runs after a restart, and bringing in the .jsonl files from before the database.

const at = "2026-11-17T00:00:00.000Z";
const folder = (name: string, branches = ["main"]) => ({
  path: `/code/${name}`,
  name,
  isGit: true,
  branch: "main",
  branches,
  githubRepo: null,
  changes: 0,
});

/** The events of a run that started and, unless `finish` is false, finished, followed by `rest`. */
function events(runId: string, rest: ((runId: string, seq: number) => RunEvent)[] = [], finish = true): RunEvent[] {
  const list: RunEvent[] = [
    {
      type: "run.started",
      runId,
      seq: 1,
      at,
      run: {
        id: runId,
        title: "Old",
        status: "running",
        plan: [],
        budget: { limitUsd: 5, spentUsd: 0 },
        startedAt: at,
      },
    },
  ];
  if (finish) list.push({ type: "run.finished", runId, seq: 2, at, status: "done", summary: "ok" });
  for (const make of rest) list.push(make(runId, list.length + 1));
  return list;
}

const landing =
  (action: LandAction) =>
  (runId: string, seq: number): RunEvent => ({
    type: "run.updated",
    runId,
    seq,
    at,
    patch: { landed: { action, note: `${action}d` }, ...(action === "push" ? {} : { workBranch: null }) },
  });

describe("reopening a saved run", () => {
  const { project } = addProject(folder("app"));
  /** A new run with these events saved. Returns its id. */
  const saved = (...args: [((runId: string, seq: number) => RunEvent)[]?, boolean?]) => {
    const { id } = createRun(project.id, { title: "Old", branch: "main", budgetUsd: 5, worktree: true, team: false });
    events(id, ...args).forEach(saveEvent);
    return id;
  };
  const statusOf = (id: string) =>
    listProjects()
      .flatMap((p) => p.runs)
      .find((r) => r.id === id)?.status;

  it.each(["merge", "push", "discard"] as const)("keeps a finished run finished after a %s", (action) => {
    const runId = saved([landing(action)]);
    const reopened = attachRun(runId);
    expect(reopened.map((e) => e.type)).toEqual(["run.started", "run.finished", "run.updated"]);
    expect(reopened.at(-1)).toMatchObject({ patch: { landed: { action } } });
    expect(statusOf(runId)).toBe("done");
  });

  it("keeps it finished after several landings", () => {
    const runId = saved([landing("push"), landing("merge")]);
    expect(attachRun(runId).filter((e) => e.type === "run.finished")).toHaveLength(1);
  });

  it("closes out a run that never finished, once", () => {
    const runId = saved([], false);
    const reopened = attachRun(runId);
    expect(reopened.at(-1)).toMatchObject({ type: "run.finished", status: "failed" });
    expect(attachRun(runId)).toEqual(reopened);
  });

  it("closes out a run whose events after run.finished aren't landings", () => {
    const bogus = (runId: string, seq: number) =>
      ({
        type: "run.updated",
        runId,
        seq,
        at,
        patch: { landed: { action: "rebase", note: "x" } },
      }) as unknown as RunEvent;
    expect(attachRun(saved([bogus])).at(-1)).toMatchObject({ type: "run.finished", status: "failed" });
  });

  it("closes out crashed runs when the app opens, and leaves unstarted ones alone", () => {
    const crashed = saved([], false);
    const { id: unstarted } = createRun(project.id, {
      title: "Later",
      branch: "main",
      budgetUsd: 5,
      worktree: true,
      team: false,
    });
    expect(statusOf(crashed)).toBe("running");
    closeOpenRuns();
    expect(statusOf(crashed)).toBe("failed");
    expect(statusOf(unstarted)).toBe("planning");
    expect(attachRun(unstarted)).toEqual([]);
  });

  it("saves an event and the status it sets together, or neither", () => {
    const runId = saved([], false);
    db().$client.exec("CREATE TRIGGER no_status BEFORE UPDATE ON run BEGIN SELECT RAISE(ABORT, 'disk trouble'); END");
    try {
      saveEvent({ type: "run.finished", runId, seq: 2, at, status: "done", summary: "ok" });
    } finally {
      db().$client.exec("DROP TRIGGER no_status");
    }
    expect(db().select().from(runEvent).where(eq(runEvent.runId, runId)).all()).toHaveLength(1);
    expect(statusOf(runId)).toBe("running");
  });

  it("corrects a finished run left as running when the app opens", () => {
    const runId = saved([landing("push")]);
    db().update(run).set({ status: "running" }).where(eq(run.id, runId)).run();
    closeOpenRuns();
    expect(statusOf(runId)).toBe("done");
    expect(savedEvents(runId)).toHaveLength(3);
  });

  it("won't start a run that isn't in the database", async () => {
    const input = { runId: "ghost", title: "t", folder: data, branch: "main", budgetUsd: 5 };
    await expect(startRun(input, () => {})).rejects.toThrow("doesn't exist");
  });
});

describe("importing old .jsonl runs", () => {
  const runs = path.join(data, "runs");
  const write = (runId: string, text: string) => fs.writeFileSync(path.join(runs, `${runId}.jsonl`), text);
  const log = (list: RunEvent[]) => list.map((e) => JSON.stringify(e) + "\n").join("");
  const row = (id: string) =>
    db()
      .select()
      .from(run)
      .all()
      .find((r) => r.id === id);

  beforeEach(() => {
    fs.rmSync(runs, { recursive: true, force: true });
    fs.mkdirSync(runs);
    db().$client.exec("PRAGMA user_version = 0");
  });

  it("keeps a finished run as it ended, and the file as it was", () => {
    const list = events("old1", [landing("push")]);
    write("old1", log(list));
    importOldRuns();
    expect(savedEvents("old1")).toEqual(list);
    expect(row("old1")).toMatchObject({ title: "Old", status: "done", budgetCents: 500, createdAt: new Date(at) });
    expect(fs.readFileSync(path.join(runs, "old1.jsonl"), "utf8")).toBe(log(list));
  });

  it("imports only once, even after the run is removed again", () => {
    write("old2", log(events("old2")));
    importOldRuns();
    const { project } = addProject(folder("two", ["main", "orca/run-old2"]));
    removeProject(project.id);
    write("old3", log(events("old3")));
    importOldRuns();
    expect(row("old2")).toBeUndefined();
    expect(row("old3")).toBeUndefined();
  });

  it("shows a run again once the folder with its branch is added", () => {
    write("old4", log(events("old4")));
    write("old5", log(events("old5")));
    importOldRuns();
    const { project } = addProject({ ...folder("four", ["trunk", "orca/run-old4"]), branch: "trunk" });
    expect(project.runs).toMatchObject([{ id: "old4", branch: "trunk" }]);
    expect(row("old5")?.projectId).toBeNull();
  });

  it("keeps what came before the damage, reported as stopped", () => {
    const text = log(events("old6", [], false)) + '{"type":"run.upd';
    write("old6", text);
    importOldRuns();
    expect(savedEvents("old6").map((e) => e.type)).toEqual(["run.started", "run.finished"]);
    expect(savedEvents("old6").at(-1)).toMatchObject({ status: "failed", summary: expect.stringContaining("damaged") });
    expect(row("old6")?.status).toBe("failed");
    expect(fs.readFileSync(path.join(runs, "old6.jsonl"), "utf8")).toBe(text);
  });

  it("shows an unreadable log as failed, and skips one it can't use without losing the others", () => {
    write("old7", "");
    write("old8", '{"type":"run.started","runId":"old8","seq":1}\n{"type":"run.finished","runId":"old8","seq":2}\n');
    write("old9", log(events("old9")));
    importOldRuns();
    expect(row("old7")?.status).toBe("failed");
    expect(row("old8")).toBeUndefined();
    expect(savedEvents("old9")).toHaveLength(2);
  });
});
