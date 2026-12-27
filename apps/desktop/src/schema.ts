import type { ProjectSource, RunEvent, RunStatus } from "@orca/shared" with { "resolution-mode": "import" };
import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core";

// The local database, orca.sqlite in the app's data folder. After changing a table run
// `pnpm --filter @orca/desktop db:generate` and commit the new migration; never edit one that has shipped.

const time = (name: string) => integer(name, { mode: "timestamp_ms" });
const createdAt = () =>
  time("created_at")
    .$defaultFn(() => new Date())
    .notNull();

/** One codebase the user works on, in one folder on this computer. */
export const project = sqliteTable("project", {
  id: text("id").primaryKey(),
  /** Used in the page's addresses (/p/:slug). */
  slug: text("slug").notNull().unique(),
  name: text("name").notNull(),
  source: text("source").$type<ProjectSource>().notNull().default("local"),
  folder: text("folder").notNull().unique(),
  defaultBranch: text("default_branch").notNull(),
  githubRepo: text("github_repo"),
  createdAt: createdAt(),
  lastOpenedAt: time("last_opened_at"),
});

/** A request the user made in a project. */
export const run = sqliteTable(
  "run",
  {
    id: text("id").primaryKey(),
    /** Null for a run imported from an old .jsonl file whose project hasn't been added again. */
    projectId: text("project_id").references(() => project.id, { onDelete: "cascade" }),
    title: text("title").notNull(),
    status: text("status").$type<RunStatus>().notNull().default("planning"),
    /** Branch the run starts from. */
    branch: text("branch").notNull(),
    budgetCents: integer("budget_cents").notNull(),
    /** false: the run works live in the project folder on its current branch instead of in a worktree. */
    worktree: integer("worktree", { mode: "boolean" }).notNull().default(true),
    /** true: a Planner, Builder, Tester and Reviewer work on the run instead of a single Builder. */
    team: integer("team", { mode: "boolean" }).notNull().default(false),
    createdAt: createdAt(),
  },
  (t) => [index("run_project_created_idx").on(t.projectId, t.createdAt)],
);

/** Everything that happened in a run, in order. The page rebuilds the run by replaying it. */
export const runEvent = sqliteTable(
  "run_event",
  {
    runId: text("run_id")
      .notNull()
      .references(() => run.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    event: text("event_json", { mode: "json" }).$type<RunEvent>().notNull(),
  },
  (t) => [primaryKey({ columns: [t.runId, t.seq] })],
);
