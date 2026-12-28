# Plan: local-first Orca

Orca's data moves onto the user's computer. The desktop app keeps projects, runs and run history in a local SQLite
file and works with no account and no server. A small hosted service comes later, for accounts, syncing run history
across devices and phone notifications, never for code. This is how t3code is built (a local server with
`~/.t3/userdata/statev2.sqlite`, and an optional relay for connecting devices), and it is what `plan.md` already
assumes for checkpoints.

**Status (28 December 2026):** phases 1 and 2 are done. Phase 3 has a release workflow; its first run (`v0.1.0`) built
the unsigned macOS installers but failed to add the Windows one to the draft. Built with SQLite rather than a bundled Postgres: a file needs no process, port or
upgrade path of its own.

## 1. Decisions

| Question                       | Decision                                                                                                   | Why                                                                                                                                                                   |
| ------------------------------ | ---------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Local-first or fully cloud?    | Local-first now; a thin cloud service later; hosted runs much later, if ever                               | Agents, folders, the Claude Code login and keys are all on the user's computer already. A cloud database would only copy them.                                        |
| Where the data lives           | One SQLite file in Electron `userData` (`orca.sqlite`), owned by the desktop main process                  | One file to back up, move or delete. Nothing to host before launch, works offline.                                                                                    |
| Who opens the database         | Electron main only. The page reaches it through `preload.ts` IPC, checked with `fromOrca` like today       | Same trust boundary as runs and keys. The page never gets a file handle or raw SQL.                                                                                   |
| Schema and migrations          | Drizzle on `node:sqlite`, the SQLite inside Electron; migrations bundled in the app and run at startup     | Same tool and table shapes as `apps/server`. No native module to rebuild per platform. Each install migrates its own file, so there's no central database to migrate. |
| Run history                    | A `run_event` table replaces the `runs/<runId>.jsonl` files                                                | One store instead of two. Existing `.jsonl` files are imported once, then left alone.                                                                                 |
| Accounts                       | Not needed to use the app. Sign-in returns with the cloud service, and only adds sync                      | A first run should be: install, pick a folder, type an idea.                                                                                                          |
| `apps/server`                  | Kept, unused by the desktop app at first. Later it becomes the sync service (accounts, devices, run index) | Better Auth, Drizzle and the routes are reusable there. It never receives code, diffs or checkpoints.                                                                 |
| The web app in a browser       | Plays the scripted demo, as it already does without the desktop app                                        | A browser has no folders or agents. The marketing site and demo still work.                                                                                           |
| What never leaves the computer | Code, diffs, checkpoints, prompts, command output, API keys                                                | The privacy promise: "your code never leaves your machine." Sync carries run titles, status and summaries at most, and only when signed in.                           |

## 2. What moves

| Today (hosted Postgres)             | Local SQLite                          | Notes                                                                                                           |
| ----------------------------------- | ------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| `user`, `session`, `account`, ...   | Nothing at first                      | Better Auth stays on the server for the later sync service.                                                     |
| `machine`                           | Nothing                               | There is one machine: this one. Comes back in the sync service as "devices".                                    |
| `project`                           | `project` (no `user_id`)              | Same columns: slug, name, source, default branch, GitHub repo, timestamps.                                      |
| `project_folder`                    | A `folder` column on `project`        | A project lives at one path on this computer. Other paths are the sync service's job.                           |
| `run`                               | `run` (no `user_id`)                  | Title, status, branch, budget, worktree, team, created. The main process sets the status from the run's events. |
| `runs/<runId>.jsonl` in `userData`  | `run_event (run_id, seq, event_json)` | Append-only, same `RunEvent`s. Replayed by the reducer in `packages/shared` as today.                           |
| `model-choice.json`, composer prefs | Stay as they are                      | Small settings; moving them gains nothing.                                                                      |
| Encrypted API keys (`safeStorage`)  | Stay as they are                      | Never in the database.                                                                                          |

## 3. Code changes

As built:

- `apps/desktop/src/db.ts`: opens `userData/orca.sqlite` with WAL on and runs the migrations in
  `apps/desktop/drizzle`. The schema is `src/schema.ts`; `pnpm --filter @orca/desktop db:generate` makes a migration.
  Drizzle has a `node:sqlite` driver only from 1.0, so the desktop app pins `1.0.0-rc.6` while the server stays on
  0.45. Move to 1.0 when it is out.
- `apps/desktop/src/projects.ts`: list, add and remove projects, create a run. IPC channels `orca:projects-*` and
  `orca:runs-create` in `main.ts`, each through `fromOrca`. Only a folder picked in the system dialog can be added.
- `apps/desktop/src/history.ts`: saves a run's events and status, closes out runs the app crashed during, and imports
  old `.jsonl` files once (`PRAGMA user_version` marks it), leaving them in place. Those files don't name their
  project, which was on the server, so an imported run stays out of sight until a folder with its `orca/run-<id>`
  branch is added.
- `apps/desktop/src/page.ts`: serves the built web app at `app://orca/`. A `file://` page can't have addresses like
  `/p/my-app`.
- `apps/desktop/src/shellPath.ts`: takes `PATH` from the user's login shell. An app opened from the Dock doesn't have
  it, so agents couldn't run node or pnpm.
- Only one Orca runs at a time, so a second one can't take the first one's runs for crashed.
- `apps/web/src/projects/store.ts`: calls the desktop bridge in the desktop app and the server in a browser.
- `apps/web/src/App.tsx`: the desktop app has no sign-in and never calls the server. `/account` shows Settings there
  (Claude Code login and API keys). Sign-in for sync isn't mentioned until it exists.
- `packages/shared`: unchanged; `Project` and `RunSummary` never had a `userId`.
- Packaging: `apps/desktop/electron-builder.cjs`, `pnpm package`. `.env` files, tests and evals are left out. So is the
  Agent SDK's own copy of Claude Code (300 MB, and not ours to redistribute): runs use the Claude Code the user
  installed, or an API key.

## 4. Phases

Each phase ends with something we can see working.

### Phase 1: Local database

- [x] Pick the SQLite driver for Electron (`node:sqlite`) and prove it opens, migrates and writes in a packaged
      build, not only in `pnpm dev`.
- [x] `db.ts`, `schema.ts` and the first migration: `project`, `run`, `run_event`.
- [x] Engine-style tests for the store: create a project, start a run, append events, replay them, delete the project
      and its runs. Throwaway files, offline.

**Done when:** the desktop main process can create, list and delete projects and runs in `orca.sqlite`, with tests.

### Phase 2: The app runs without the server

- [x] IPC for projects and runs; `store.ts` uses it in the desktop app.
- [x] Run events go to `run_event`; old `.jsonl` files are imported once.
- [x] No sign-in gate in the desktop app. Account page reworded.
- [x] Check end to end, in the packaged app with an empty data folder and no server: add a folder, run a fake agent,
      approve, reopen it after a restart, reopen one the app was killed during.

**Done when:** a fresh install with no server and no account runs an agent and shows its history after a restart.

### Phase 3: Ship it

- [x] electron-builder config for macOS (`.dmg`, arm64 and x64) and Windows (NSIS `.exe`).
- [x] An unsigned macOS `.dmg` (Apple silicon) that installs and does a fake run. The Intel one does too, tried only under Rosetta, slowly.
- [ ] A real run from the packaged app on a clean user account, and the Windows installer built and tried on Windows (only the unpacked app builds on a Mac). Agents run
      commands with `bash`, so Windows needs Git Bash on `PATH`.
- [ ] Bundle the fonts: the page still loads them from Google, and falls back to system fonts offline.
- [ ] Signing: Apple Developer ID with notarization; a Windows code-signing certificate.
- [x] Auto-update with electron-updater from GitHub Releases, in signed builds only (`apps/desktop/src/updates.ts`).
      Tried against a local feed up to the install, which macOS refuses without a certificate.
- [x] A release workflow: tag → tests → macOS and Windows installers → draft GitHub Release. In its first run, `v0.1.0`,
      the Windows job failed at "Add to the draft release".

**Done when:** a tagged release produces signed installers, and an installed copy updates itself to the next tag.

#### Making a release

The version is `version` in `apps/desktop/package.json` (semver, tags are `v1.2.3`); the installers' names and the
Settings page take it from there. The other packages' versions mean nothing. Add a line to `CHANGELOG.md` under
"Unreleased" with each change a user would notice. Then, on an up-to-date `main`:

1. `pnpm release minor --dry-run` (or `patch`, `major`, `1.2.3`) shows the version and its notes, and changes nothing.
2. `pnpm release minor` sets the version, dates the changelog, commits and tags. It pushes nothing.
3. `git push --atomic origin main v0.1.0` (it prints the line) starts `.github/workflows/release.yml`: does the tag
   match the version, typecheck and tests, then the macOS and Windows installers onto a **draft** release.
4. Try the installers from the draft, then publish it on GitHub. Installed signed apps look for a new version when they
   open and every six hours, download it, and install it when the user quits.

macOS and Windows build separately, so one failing keeps the other's installers; "Re-run failed jobs" adds the missing
ones. Never reuse a published version: fix it in the next patch.

Signing is one switch, `CSC_LINK` in `apps/desktop/electron-builder.cjs`. The workflow sets it when a system's
repository secrets are all there. Otherwise it builds unsigned, says so on the run's page, and leaves auto-update off:

| Secret                                    | What it is                                                                  |
| ----------------------------------------- | --------------------------------------------------------------------------- |
| `MAC_CSC_LINK`, `MAC_CSC_KEY_PASSWORD`    | "Developer ID Application" certificate as a base64 `.p12`, and its password |
| `APPLE_ID`, `APPLE_APP_SPECIFIC_PASSWORD` | Apple account for notarization, and an app-specific password for it         |
| `APPLE_TEAM_ID`                           | The Apple Developer team's ID                                               |
| `WIN_CSC_LINK`, `WIN_CSC_KEY_PASSWORD`    | Windows code-signing certificate as a base64 `.pfx`, and its password       |

Windows certificates are now mostly sold on a hardware token or as a cloud service, with no `.pfx` to export. Check
before buying one; a cloud service needs its own signing settings in `electron-builder.cjs`.

Updates need the repository to stay public. Installed apps can't read a private one's releases without a token, and a
token must never ship in the app.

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

- The engine (`packages/engine`) doesn't change: it runs in Electron main and writes nothing to a database.
- `RunEvent`s and the reducer in `packages/shared`: the UI rebuilds a run from events, wherever they are stored.
- The gate, the policy, worktrees and the review panel.
- The Phase F SQLite checkpointer in `plan.md` can share `orca.sqlite` (its own tables) or use a file of its own.

## 6. Open questions

1. **SQLite driver in Electron:** settled, `node:sqlite`. Electron 45 (Node 24) has it without a flag.
2. **Existing hosted data:** settled, start fresh. It is only development data, and nothing on the server is changed.
3. **GitHub projects** (`source: "github"`, "Connect GitHub repo…"): without an account, the GitHub sign-in moves to
   the desktop app (device flow, token in the keychain), or waits for Phase 4.
4. **Backups:** do we offer an export, or tell users the file's location? t3code ships a `doctor` command for
   compacting its database.
5. **The browser web app:** keep it signed-in against the server until Phase 4, or make it demo-only now and simpler.
6. **One machine, one folder:** is a project at two paths on the same computer (two clones) worth supporting?
