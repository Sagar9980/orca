import { describe, expect, it } from "vitest";
import { data } from "./data";
import fs from "node:fs";
import path from "node:path";
import type { FolderInfo } from "../src/folders";
import { closeDb, db } from "../src/db";
import { savedEvents, saveEvent } from "../src/history";
import { addProject, createRun, listProjects, removeProject, runExists } from "../src/projects";
import { runEvent } from "../src/schema";

const folder = (name: string, dir = `/code/${name}`): FolderInfo => ({
  path: dir,
  name,
  isGit: true,
  branch: "main",
  branches: ["main"],
  githubRepo: "me/app",
  changes: 0,
});
const input = { title: "Add a login page", branch: "main", budgetUsd: 5, worktree: true, team: false };

describe("projects", () => {
  it("starts empty, in a file only the user can read", () => {
    expect(listProjects()).toEqual([]);
    if (process.platform !== "win32") expect(fs.statSync(path.join(data, "orca.sqlite")).mode & 0o777).toBe(0o600);
  });

  it("adds a folder once, and gives same-named folders their own slug", () => {
    const first = addProject(folder("My App"));
    expect(first).toMatchObject({
      existed: false,
      project: { slug: "my-app", folder: "/code/My App", githubRepo: "me/app", runs: [] },
    });
    expect(addProject(folder("My App"))).toMatchObject({ existed: true, project: { id: first.project.id } });
    expect(addProject(folder("My App", "/other/My App")).project.slug).toBe("my-app-2");
  });

  it("never makes a run's own branch the default one", () => {
    const on = (name: string, branches: string[]) =>
      addProject({ ...folder(name), branch: branches[0]!, branches }).project.defaultBranch;
    expect(on("on-run", ["orca/run-x", "feature", "master"])).toBe("master");
    expect(on("only-feature", ["orca/run-x", "feature"])).toBe("feature");
    expect(on("on-feature", ["feature", "main"])).toBe("feature");
  });

  it("keeps a run and its events after the app restarts", () => {
    const { project } = addProject(folder("kept"));
    const run = createRun(project.id, { ...input, title: "  Add a login page ", worktree: false, team: true });
    expect(run).toMatchObject({ title: "Add a login page", status: "planning", worktree: false, team: true });
    const at = new Date().toISOString();
    saveEvent({
      type: "run.started",
      runId: run.id,
      seq: 1,
      at,
      run: { id: run.id, title: "t", status: "running", plan: [], budget: { limitUsd: 5, spentUsd: 0 }, startedAt: at },
    });
    saveEvent({ type: "run.finished", runId: run.id, seq: 2, at, status: "done", summary: "ok" });

    closeDb();
    expect(listProjects().find((p) => p.id === project.id)?.runs).toEqual([{ ...run, status: "done" }]);
    expect(savedEvents(run.id).map((e) => e.type)).toEqual(["run.started", "run.finished"]);
  });

  it("removes a project with its runs and their events", () => {
    const { project } = addProject(folder("gone"));
    const run = createRun(project.id, input);
    const at = new Date().toISOString();
    const finished = { type: "run.finished", runId: run.id, seq: 1, at, status: "done", summary: "ok" } as const;
    saveEvent(finished);
    const events = () =>
      db()
        .select()
        .from(runEvent)
        .all()
        .filter((e) => e.runId === run.id);
    expect(events()).toHaveLength(1);

    expect(removeProject(project.id)).toEqual([run.id]);
    expect(runExists(run.id)).toBe(false);
    expect(events()).toEqual([]);
    // A run still going when its project is removed reports a few more events; they are dropped.
    saveEvent({ ...finished, seq: 2 });
    expect(events()).toEqual([]);
  });

  it.each([
    ["a short title", { title: "a" }],
    ["an option-like branch", { branch: "--force" }],
    ["a branch with spaces", { branch: "a b" }],
    ["no budget", { budgetUsd: 0 }],
    ["too much budget", { budgetUsd: 1000 }],
    ["a missing worktree choice", { worktree: undefined }],
  ])("refuses a run with %s", (_what, wrong) => {
    const { project } = addProject(folder("checked"));
    expect(() => createRun(project.id, { ...input, ...wrong })).toThrow();
    expect(listProjects().find((p) => p.id === project.id)?.runs).toEqual([]);
  });

  it("refuses a run in a project that doesn't exist", () => {
    expect(() => createRun("nope", input)).toThrow("doesn't exist");
  });
});
