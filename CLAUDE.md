# Orca

An AI agent orchestration platform. The user states an idea in plain words; Orca plans the work, runs a team of Claude
agents, verifies the result, and only asks the human for decisions, credentials and approvals. Full vision:
[README.md](README.md).

## Context files

Plans and decisions live in `contexts/`. Read them before starting work on agents or the orchestrator.

- Agent engine plan (LangGraph, our own loops, orchestrator, phases): @contexts/plan.md
- Many agents on one task (orchestrator, roster, fix loop): [contexts/orchestrator.md](contexts/orchestrator.md)
- Browser and computer control (tools, approval rules, phases): [contexts/computer-control.md](contexts/computer-control.md)
- Local-first data (SQLite in the desktop app, optional sync later, shipping installers):
  [contexts/local-first.md](contexts/local-first.md)

## Repo layout

pnpm monorepo, TypeScript everywhere.

- `packages/shared`: run model, `RunEvent`s and the reducer that rebuilds a run from events. Build it before the apps
  use it (`pnpm build:shared`).
- `packages/engine`: the agent engine (LangGraph worker loop + tools). Plain Node; run it on the test project with
  `pnpm --filter @orca/engine fix` (`--model`, `--budget 0.25`, `--turns 30`; `--team` for a team run, with `--fake` for
  the scripted model or `--runner claude-code` for the user's Claude Code login); edits and ordinary commands run on their own,
  as do installs of listed packages, localhost requests and git commands that only list; new packages, the network and git
  history ask y/n. Agents never open `.env` files: they may run the program that uses them, with the values hidden from
  everything a tool returns (`src/secrets.ts`), and tell the user which names to add. When the project holds a `.env` file, only simple reads, the project's own checks
  and program (test, lint, typecheck, build, start), localhost requests and git commands that only list run without a yes (`src/policy.ts`; worktree runs never get `.env` copied in); it works on its own `orca/run-*` branch
  in a git worktree, or live in the project folder on its current branch when the idea box's Worktree box is unchecked
  (`openFolder` in `src/workspace.ts`; changes are then left uncommitted). A run first fetches the branch's remote and starts from its
  new commits; on its own branch the agent commits each step, and a finished run's branch is merged, pushed for a PR
  or discarded from the run page (`src/review.ts`, `ReviewPanel` in the web app). `startRun({ team: true })` runs a
  Planner, Builder, Tester and Reviewer with a fix loop (`src/orchestrator.ts`, roles in `src/roster.ts`). `browser: true` (`fix --browser`)
  gives the worker Google Chrome (`src/browser.ts`, rules in `src/browserPolicy.ts`; its tests need Chrome installed) in
  a lasting profile of Orca's own, where only the user signs in (`src/browserProfile.ts`;
  `pnpm --filter @orca/engine browser open | clear`). Defaults to `claude-haiku-5-5` to keep testing cheap. Needs
  `ANTHROPIC_API_KEY` in `packages/engine/.env`.
- Evals: `pnpm --filter @orca/engine eval` runs the tasks in `packages/engine/evals/tasks` and reports pass rate, cost
  and turns (`--repeat 3`, `--baseline evals/results/<run>` to compare, task names to run only those; `--team` for
  team runs, `--runner claude-code` on the user's Claude Code login, which reports tokens but no cost). Run it before
  and after changing a prompt, the loop or the model. Each task is graded by a check the agent can't edit; a new task
  needs a `solution/`, which the engine tests use to prove it can pass.
- `apps/web`: React + Vite UI, styled with Tailwind v4 and shadcn/ui conventions. Colors are tokens in
  `src/index.css` (`bg-panel`, `text-muted-foreground`, `border-border-strong`, status `tone-*` classes); shared parts
  are in `src/components/ui` (`Button`, `Input`, `Badge`), built with `cva` and `cn()`. Use tokens, not hex colors.
  `components.json` lets `pnpm dlx shadcn@latest add <name>` add shadcn components. Runs come through the `RunSource` interface: `src/run/desktopSource.ts` for real runs
  in the desktop app when the project's folder is on this computer, else the scripted demo (`src/run/demoSource.ts`).
- `apps/server`: Fastify + Drizzle/Postgres + Better Auth. Projects, machines, project folders, runs. Only the web app in
  a browser uses it; the desktop app needs no server, database or account.
- `apps/desktop`: Electron. Keeps projects, runs and run history in `orca.sqlite` in its data folder (`src/db.ts`,
  `src/projects.ts`, `src/history.ts`). Picks local folders and runs the engine in the main process (`src/runs.ts`); the page
  reaches it only through `src/preload.ts`, and every IPC call is checked with `fromOrca` in `src/main.ts`. Runs use
  the user's own Claude Code login first (`claude auth login`; `packages/engine/src/claudeCode.ts` drives it through
  the Claude Agent SDK, with Orca's policy in a `PreToolUse` hook and approvals in `canUseTool`), else the user's
  Anthropic key is saved from the Settings page, encrypted with `safeStorage` (`src/apiKey.ts`); the page only sees
  its last four characters. In development `packages/engine/.env` is the fallback; `pnpm dev:fake`
  (`ORCA_FAKE_MODEL=1`) runs agents on scripted model replies for free.
- `apps/marketing`: Next.js landing page. Read `apps/marketing/AGENTS.md` before editing it.

## Commands

Node 26 and pnpm 12, pinned in the root `package.json` (`engines`, `packageManager`). Installs on other versions are
refused (`engineStrict` in `pnpm-workspace.yaml`).

- `pnpm dev`: shared + server + web + desktop together (`dev:web`, `dev:server`, `dev:desktop`, `dev:marketing` for one).
- `pnpm typecheck`: typecheck every package.
- `pnpm test`: Vitest. Engine tests (`packages/engine/test/`) run offline on scripted model replies and throwaway git
  repos, so they cost nothing; `pnpm --filter @orca/engine test:watch` while working on the engine.
- `pnpm package`: installers in `apps/desktop/release` (`--mac dmg --arm64` for one). Unsigned for now. Start any build
  on a throwaway data folder with `--user-data-dir=<folder>`.
- `pnpm release patch|minor|major [--dry-run]`: sets the desktop app's version, dates `CHANGELOG.md`, commits and tags,
  on an up-to-date `main`. Pushing the tag builds a draft GitHub Release. Add a line to `CHANGELOG.md` with each change
  a user would notice. Steps and signing secrets: [contexts/local-first.md](contexts/local-first.md).
- `pnpm --filter @orca/server db:generate` / `db:migrate`: the server's Drizzle migrations.
  `pnpm --filter @orca/desktop db:generate`: the desktop app's, which run by themselves when it opens.
- Env: copy `apps/server/.env.example` and `apps/web/.env.example` to `.env`. Never commit `.env`.

## Conventions

- Match the surrounding code: short doc comments explaining why, plain names, no extra abstractions.
- Prettier: printWidth 120, LF. Don't reformat files you didn't change.
- Agents never get the user's API key or other secrets in prompts or logs.
