import type { Project, RunSummary } from "@orca/shared" with { "resolution-mode": "import" };
import { and, desc, eq, inArray, isNull, like, or } from "drizzle-orm";
import { randomBytes } from "node:crypto";
import { db } from "./db";
import type { FolderInfo } from "./folders";
import { project, run } from "./schema";

// The user's projects and their runs, in the local database. The page reaches these through IPC (main.ts), so
// everything it sends is checked here.

const newId = () => randomBytes(12).toString("base64url");

const RUNS_PER_PROJECT = 50;

const toRunSummary = (r: typeof run.$inferSelect, projectId: string): RunSummary => ({
  id: r.id,
  projectId,
  title: r.title,
  status: r.status,
  branch: r.branch,
  budgetUsd: r.budgetCents / 100,
  worktree: r.worktree,
  team: r.team,
  createdAt: r.createdAt.toISOString(),
});

function toProject(p: typeof project.$inferSelect): Project {
  const runs = db()
    .select()
    .from(run)
    .where(eq(run.projectId, p.id))
    .orderBy(desc(run.createdAt))
    .limit(RUNS_PER_PROJECT)
    .all();
  return {
    id: p.id,
    slug: p.slug,
    name: p.name,
    source: p.source,
    defaultBranch: p.defaultBranch,
    githubRepo: p.githubRepo,
    folder: p.folder,
    createdAt: p.createdAt.toISOString(),
    lastOpenedAt: p.lastOpenedAt?.toISOString() ?? null,
    runs: runs.map((r) => toRunSummary(r, p.id)),
  };
}

/** Newest first, each with its latest runs. */
export function listProjects(): Project[] {
  return db().select().from(project).orderBy(desc(project.createdAt)).all().map(toProject);
}

/** "My App" → "my-app"; adds -2, -3… when that slug is taken. */
function freeSlug(name: string): string {
  const base =
    name
      .toLowerCase()
      .normalize("NFKD")
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-+|-+$/g, "")
      .slice(0, 48) || "project";
  const taken = new Set(
    db()
      .select({ slug: project.slug })
      .from(project)
      .where(or(eq(project.slug, base), like(project.slug, `${base}-%`)))
      .all()
      .map((r) => r.slug),
  );
  if (!taken.has(base)) return base;
  for (let n = 2; ; n++) if (!taken.has(`${base}-${n}`)) return `${base}-${n}`;
}

/** The branch a run works on. */
const RUN_BRANCH = /^orca\/run-(.+)$/;

const mainBranch = (branches: string[]) => ["main", "master"].find((b) => branches.includes(b));

/** The branch the folder is on, unless that is a run's own: new runs start from it and merge back into it. */
function startBranch({ branch, branches }: FolderInfo): string {
  if (branch && !RUN_BRANCH.test(branch)) return branch;
  return mainBranch(branches) ?? branches.find((b) => !RUN_BRANCH.test(b)) ?? "main";
}

/** Connects a folder, or finds the project already in it (`existed`). */
export function addProject(folder: FolderInfo): { project: Project; existed: boolean } {
  const existing = db().select().from(project).where(eq(project.folder, folder.path)).get();
  if (existing) return { project: toProject(existing), existed: true };
  const row = db()
    .insert(project)
    .values({
      id: newId(),
      slug: freeSlug(folder.name),
      name: folder.name || "Project",
      folder: folder.path,
      defaultBranch: startBranch(folder),
      githubRepo: folder.githubRepo,
      lastOpenedAt: new Date(),
    })
    .returning()
    .get();
  adoptRuns(row, folder.branches);
  return { project: toProject(row), existed: false };
}

/**
 * Gives a new project the runs imported from old .jsonl files that worked in its folder. Those files don't say which
 * project they were for, but each run's branch is named after it. The branch it started from is lost, so a merge goes
 * to main or master, or the project's default branch without one.
 */
function adoptRuns(to: typeof project.$inferSelect, branches: string[]) {
  const ids = branches.flatMap((b) => RUN_BRANCH.exec(b)?.[1] ?? []);
  if (!ids.length) return;
  db()
    .update(run)
    .set({ projectId: to.id, branch: mainBranch(branches) ?? to.defaultBranch })
    .where(and(isNull(run.projectId), inArray(run.id, ids)))
    .run();
}

/** Forgets a project with its runs and their history; the folder and its branches stay. Returns its runs' ids. */
export function removeProject(id: unknown): string[] {
  if (typeof id !== "string") throw new Error("Invalid project.");
  const runs = db().select({ id: run.id }).from(run).where(eq(run.projectId, id)).all();
  db().delete(project).where(eq(project.id, id)).run();
  return runs.map((r) => r.id);
}

/** Git allows a lot in branch names; this keeps out whitespace, control characters and option-like names. */
const BRANCH_NAME = /^(?!-)[^\s~^:?*[\\\x00-\x1f\x7f]{1,255}$/;

/** Saves a new run in a project. Nothing starts yet: that is startRun in runs.ts. */
export function createRun(projectId: unknown, input: unknown): RunSummary {
  const i = (input ?? {}) as Record<string, unknown>;
  const title = typeof i.title === "string" ? i.title.trim() : "";
  if (title.length < 3) throw new Error("Describe what to build in a few words.");
  if (title.length > 2000) throw new Error("That's too long. Keep it under 2,000 characters.");
  const ok =
    typeof projectId === "string" &&
    typeof i.branch === "string" &&
    BRANCH_NAME.test(i.branch) &&
    typeof i.budgetUsd === "number" &&
    i.budgetUsd > 0 &&
    i.budgetUsd <= 100 &&
    typeof i.worktree === "boolean" &&
    typeof i.team === "boolean";
  if (!ok) throw new Error("Invalid run.");

  const { branch, budgetUsd, worktree, team } = i as {
    branch: string;
    budgetUsd: number;
    worktree: boolean;
    team: boolean;
  };
  const opened = db().update(project).set({ lastOpenedAt: new Date() }).where(eq(project.id, projectId)).run();
  if (!opened.changes) throw new Error("That project doesn't exist anymore.");
  const row = db()
    .insert(run)
    .values({ id: newId(), projectId, title, branch, budgetCents: Math.round(budgetUsd * 100), worktree, team })
    .returning()
    .get();
  return toRunSummary(row, projectId);
}

export function runExists(runId: string): boolean {
  return !!db().select({ id: run.id }).from(run).where(eq(run.id, runId)).get();
}
