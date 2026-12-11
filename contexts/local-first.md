# Plan: local-first Orca

Orca's data moves onto the user's computer. The desktop app keeps projects, runs and run history in a local SQLite
file and works with no account and no server. A small hosted service comes later, for accounts, syncing run history
across devices and phone notifications, never for code. This is how t3code is built (a local server with
`~/.t3/userdata/statev2.sqlite`, and an optional relay for connecting devices), and it is what `plan.md` already
assumes for checkpoints.

## 1. Decisions

| Question                       | Decision                                                                                                   | Why                                                                                                                                         |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| Local-first or fully cloud?    | Local-first now; a thin cloud service later; hosted runs much later, if ever                               | Agents, folders, the Claude Code login and keys are all on the user's computer already. A cloud database would only copy them.              |
| Where the data lives           | One SQLite file in Electron `userData` (`orca.sqlite`), owned by the desktop main process                  | One file to back up, move or delete. Nothing to host before launch, works offline.                                                          |
| Who opens the database         | Electron main only. The page reaches it through `preload.ts` IPC, checked with `fromOrca` like today       | Same trust boundary as runs and keys. The page never gets a file handle or raw SQL.                                                         |
| Schema and migrations          | Drizzle with its SQLite driver; migrations bundled in the app and run at startup                           | Same tool and table shapes as `apps/server` today. Each install migrates its own file, so there's no central database to migrate.           |
| Run history                    | A `run_event` table replaces the `runs/<runId>.jsonl` files                                                | One store instead of two. Existing `.jsonl` files are imported once, then left alone.                                                       |
| Accounts                       | Not needed to use the app. Sign-in returns with the cloud service, and only adds sync                      | A first run should be: install, pick a folder, type an idea.                                                                                |
| `apps/server`                  | Kept, unused by the desktop app at first. Later it becomes the sync service (accounts, devices, run index) | Better Auth, Drizzle and the routes are reusable there. It never receives code, diffs or checkpoints.                                       |
| The web app in a browser       | Plays the scripted demo, as it already does without the desktop app                                        | A browser has no folders or agents. The marketing site and demo still work.                                                                 |
| What never leaves the computer | Code, diffs, checkpoints, prompts, command output, API keys                                                | The privacy promise: "your code never leaves your machine." Sync carries run titles, status and summaries at most, and only when signed in. |

## 2. What moves

| Today (hosted Postgres)             | Local SQLite                          | Notes                                                                                 |
| ----------------------------------- | ------------------------------------- | ------------------------------------------------------------------------------------- |
| `user`, `session`, `account`, ...   | Nothing at first                      | Better Auth stays on the server for the later sync service.                           |
| `machine`                           | Nothing                               | There is one machine: this one. Comes back in the sync service as "devices".          |
| `project`                           | `project` (no `user_id`)              | Same columns: slug, name, source, default branch, GitHub repo, timestamps.            |
| `project_folder`                    | A `folder` column on `project`        | A project lives at one path on this computer. Other paths are the sync service's job. |
| `run`                               | `run` (no `user_id`)                  | Title, status, branch, budget, worktree, team (from `feat/orchestrator`), timestamps. |
| `runs/<runId>.jsonl` in `userData`  | `run_event (run_id, seq, event_json)` | Append-only, same `RunEvent`s. Replayed by the reducer in `packages/shared` as today. |
| `model-choice.json`, composer prefs | Stay as they are                      | Small settings; moving them gains nothing.                                            |
| Encrypted API keys (`safeStorage`)  | Stay as they are                      | Never in the database.                                                                |

## 3. Code changes

- `apps/desktop/src/db.ts` (new): opens `userData/orca.sqlite` with WAL on, runs bundled migrations, exports the
  Drizzle client. The schema lives in `apps/desktop/src/schema.ts`.
- `apps/desktop/src/projects.ts` (new): the project and run calls `apps/server/src/http/project-routes.ts` makes today
  (list, add, remove, start a run, save its status), against SQLite. IPC channels `orca:projects-*` and `orca:runs-*`
  in `main.ts`, each through `fromOrca`, with inputs checked the way `parseStart` checks a run.
- `apps/desktop/src/runs.ts`: `saveEvent` and `savedEvents` read and write `run_event` instead of `.jsonl` files. A
  one-time import moves old files into the table.
- `apps/web/src/projects/store.ts`: calls the desktop bridge instead of `api()` when running in the desktop app. In a
  browser it keeps today's server calls until the sync service replaces them, or falls back to the demo.
- `apps/web/src/App.tsx`: in the desktop app, no sign-in gate. The Account page keeps API keys and the Claude Code
  login, and shows sign-in as optional ("sync your runs across devices").
- `packages/shared`: `Project` and `RunSummary` drop `userId` where the page doesn't need it. Types stay shared between
  the desktop store and the later sync service.
- Packaging (needed to ship anyway): electron-builder for `.dmg` and `.exe`, the SQLite driver rebuilt for Electron,
  migrations and the web build inside the app, the Claude Agent SDK binary unpacked from the archive.

## 4. Phases

Each phase ends with something we can see working.

### Phase 1: Local database

- [ ] Pick the SQLite driver for Electron (see open question 1) and prove it opens, migrates and writes in a packaged
      build, not only in `pnpm dev`.
- [ ] `db.ts`, `schema.ts` and the first migration: `project`, `run`, `run_event`.
- [ ] Engine-style tests for the store: create a project, start a run, append events, replay them, delete the project
      and its runs. Throwaway files, offline.

**Done when:** the desktop main process can create, list and delete projects and runs in `orca.sqlite`, with tests.

### Phase 2: The app runs without the server

- [ ] IPC for projects and runs; `store.ts` uses it in the desktop app.
- [ ] Run events go to `run_event`; old `.jsonl` files are imported once.
- [ ] No sign-in gate in the desktop app. Account page reworded.
- [ ] Check end to end with `pnpm dev:desktop` and the server stopped: add a folder, run a fake team, reopen it after a
      restart, discard its branch.

**Done when:** a fresh install with no server and no account runs an agent and shows its history after a restart.

### Phase 3: Ship it

- [ ] electron-builder config for macOS (`.dmg`, arm64 and x64) and Windows (NSIS `.exe`).
- [ ] An unsigned build that installs and runs a real Claude Code run on a clean user account.
- [ ] Signing: Apple Developer ID with notarization; a Windows code-signing certificate.
- [ ] Auto-update with electron-updater from GitHub Releases.
- [ ] A release workflow: tag → build on macOS and Windows runners → upload to a release.

**Done when:** a tagged release produces signed installers, and an installed copy updates itself to the next tag.

### Phase 4: Optional sync service (later)

- [ ] `apps/server` becomes the sync service: Better Auth accounts, devices, and a run index (title, status, summary,
      times). No code, diffs, prompts or command output.
- [ ] Signing in from the desktop app links this computer as a device and uploads the run index.
- [ ] The web app, signed in, shows runs from all devices, read-only.
- [ ] Phone notifications when a run needs the human (the "needs you" cards), like t3code's relay.

**Done when:** a run started on one computer shows its status on another device, and nothing but the index left the
first one.

### Phase 5: Hosted runs (much later, maybe)

Only if the "zero menu" product needs it: agents in cloud sandboxes for users with no local setup, and "Orca pays"
billing. Listed in `plan.md` under "Not doing yet". It would need sandbox compute, holding user code on our servers,
and isolation between users.

## 5. What stays the same

- The engine (`packages/engine`) doesn't change: it already runs in Electron main and writes nothing to a database.
- `RunEvent`s and the reducer in `packages/shared`: the UI rebuilds a run from events, wherever they are stored.
- The gate, the policy, worktrees and the review panel.
- The Phase F SQLite checkpointer in `plan.md` can share `orca.sqlite` (its own tables) or use a file of its own.

## 6. Open questions

1. **SQLite driver in Electron:** `node:sqlite` if Electron's bundled Node has it unflagged (no native build), else
   `better-sqlite3` rebuilt for Electron. Drizzle supports both. Check against the Electron version we ship.
2. **Existing hosted data:** is there any user data on the server worth exporting into the local file, or do we start
   fresh? Today it is only development data.
3. **GitHub projects** (`source: "github"`, "Connect GitHub repo…"): without an account, the GitHub sign-in moves to
   the desktop app (device flow, token in the keychain), or waits for Phase 4.
4. **Backups:** do we offer an export, or tell users the file's location? t3code ships a `doctor` command for
   compacting its database.
5. **The browser web app:** keep it signed-in against the server until Phase 4, or make it demo-only now and simpler.
6. **One machine, one folder:** is a project at two paths on the same computer (two clones) worth supporting?
