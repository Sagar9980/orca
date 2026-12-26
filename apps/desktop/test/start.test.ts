import { afterAll, beforeAll, expect, it } from "vitest";
import { data } from "./data";
import type { RunEvent } from "@orca/shared";
import { execFileSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { inspectFolder } from "../src/folders";
import { addProject, createRun, removeProject } from "../src/projects";

const folder = path.join(data, "repo");
const git = (...args: string[]) => execFileSync("git", ["-C", folder, ...args], { encoding: "utf8" });
const runBranches = () => git("branch", "--list", "orca/run-*").trim();

let runs: typeof import("../src/runs");

beforeAll(async () => {
  // Read when runs.ts loads, so it is set before the import.
  process.env.ORCA_FAKE_MODEL = "1";
  runs = await import("../src/runs");
  fs.mkdirSync(folder);
  git("init", "-q", "-b", "main");
  fs.writeFileSync(path.join(folder, "README.md"), "# Test\n");
  git("add", ".");
  git("-c", "user.name=Test", "-c", "user.email=t@localhost", "-c", "commit.gpgsign=false", "commit", "-qm", "First");
});

// Runs before data.ts removes the folder and closes the database, even when a test failed.
afterAll(() => runs.stopAllRuns());

/** A saved run in the test repo, and what starts it. */
async function newRun() {
  const { project } = addProject(await inspectFolder(folder));
  const input = { title: "Add a login page", branch: "main", budgetUsd: 1, worktree: true, team: false };
  const run = createRun(project.id, input);
  return { projectId: project.id, runId: run.id, start: { ...input, runId: run.id, folder } };
}

it("doesn't start a run whose project is removed while it is starting", async () => {
  const { projectId, runId, start } = await newRun();
  const events: RunEvent[] = [];
  const starting = runs.startRun(start, (e) => events.push(e));
  runs.stopRuns(removeProject(projectId));
  await expect(starting).rejects.toThrow("doesn't exist anymore");
  // Had it started anyway, this would wait until its branch was made.
  await runs.stopAllRuns();
  expect(events).toEqual([]);
  expect(runs.attachRun(runId)).toEqual([]);
  expect(runBranches()).toBe("");
});

it("starts a run once when it is asked to twice at the same time", async () => {
  const { runId, start } = await newRun();
  const events: RunEvent[] = [];
  const broadcast = (e: RunEvent) => events.push(e);
  const [first, second] = await Promise.all([runs.startRun(start, broadcast), runs.startRun(start, broadcast)]);
  await runs.stopAllRuns();
  expect(events.filter((e) => e.type === "run.started")).toHaveLength(1);
  expect(events.filter((e) => e.type === "run.finished")).toHaveLength(1);
  for (const replay of [first, second]) expect(replay[0]).toMatchObject({ type: "run.started", runId });
});
