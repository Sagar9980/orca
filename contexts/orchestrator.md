# Plan: many agents on one task (Phase E)

Today a run is one Builder with one worker (`startRun` in `packages/engine/src/run.ts`). This plan turns a run into a
team: Orca plans the task, a Builder makes the change, a Tester proves it, a Reviewer checks it, and Orca verifies the
result against acceptance criteria and sends failures back to the Builder. Phase E in [plan.md](plan.md).

## 1. Decisions

| Question                    | Decision                                                                                                  | Why                                                                                                    |
| --------------------------- | --------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------ |
| Outer loop                  | A new orchestrator `StateGraph`: analyze → plan → ask → build → test → review → verify → (fix ⟲) → report | Fixed frame from plan.md; the plan decides which agents run and with what mission.                     |
| Sequential or parallel?     | **Sequential first**, all agents in the run's one worktree, one after another                             | No merge conflicts to solve yet. Parallel worktrees + `Send` is Phase F, once the hand-offs work.      |
| What is an agent?           | A role from a roster (config), run with the existing worker (own loop or Claude Code)                     | The worker loop and gate already work; an agent is a worker with a role prompt, a policy and limits.   |
| Who judges "done"?          | Orca runs the acceptance checks itself (commands from the plan), plus the Reviewer's verdict              | A command's exit code can't be talked into passing. The model's own "done" is not enough.             |
| Plan output                 | JSON in the reply, validated with zod, retried once on bad JSON. No forced tool                           | `tool_choice` any/named returns a 400 on Opus 5.5 (plan.md risk 1).                                    |
| Hand-offs                   | Each agent ends with a short report; the next agent gets the task, the plan, prior reports and the diff   | Agents don't share message history, so context stays small and each prompt stays cacheable.            |
| Budget                      | One run budget. Each agent gets what's left, capped by a per-role share                                   | A runaway Builder can't leave nothing for the Tester and Reviewer.                                     |
| Retry limit                 | Up to 2 fix rounds (Builder → Tester → verify), then report what still fails                              | Each round costs a full pass; past 2 the evals will show if more ever helps.                           |
| Models                      | Per role, default Haiku while developing. Planner and Reviewer are the first to try on Opus               | Measure cost per finished task before moving roles to cheaper models (plan.md).                        |
| Events                      | Same `RunEvent`s. One `agent.spawned` per role, one worker sub-agent each; plan steps from the planner     | The model, reducer and UI already draw many agents and sub-agents.                                     |

## 2. Roster

Roles live in `packages/engine/src/roster.ts`, as config, not code paths.

| Role     | Job                                                                             | Gate policy                                                     |
| -------- | ------------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Builder  | Make the change. Commit each step.                                              | Today's policy.                                                 |
| Tester   | Write or extend tests for the acceptance criteria, run them, report failures.   | Edits only test files (`test/`, `*.test.*`, `*_test.*`, ...).   |
| Reviewer | Read the run's diff against the criteria; reply `pass` or a list of issues.     | Read-only: no edits, only read-only commands (`git diff`, ...). |

Each role has: `name`, `prompt` (added to the worker's system prompt), `policy` (a function wrapping `decide`),
`model`, `maxTurns`, `budgetShare`. Role policies are enforced in the gate (and `decideClaudeTool` for Claude Code),
never only in the prompt.

## 3. The orchestrator graph

```
START → analyze → plan → ask? → build → test → review → verify ──pass──> report → END
                          │                                │ fail, rounds < 2
                          └─ interrupt() for questions     └──> build (with the failures)
```

State: `task`, `plan` (steps, agents, criteria, questions), `reports` (per agent, per round), `round`, `spentUsd`,
`verdict`.

- **analyze**: one model call with read-only tools (a short worker run as `Planner`): look at the repo, find how tests
  run.
- **plan**: JSON `{ steps, agents: [{ role, mission }], criteria: [{ text, command? }], questions }`. A plan may skip
  roles (a docs change needs no Tester). Emits `run.plan_updated`.
- **ask**: `interrupt()` with the plan's questions as `decision` HumanRequests; skipped when there are none.
- **build / test / review**: `runAgent(role, mission, context)`. Spawns the agent on first use, reuses its card on
  later rounds.
- **verify**: run each criterion's command through the gate in the worktree; pass = all exit 0 and Reviewer says pass.
- **report**: summary of what changed, which criteria passed, what's left; then `closeWorkspace` as today.

## 4. Code changes

1. **`run.ts` → per-agent emitters.** `message`, `status` and `askHuman` take an `agentId` / worker id instead of the
   `AGENT` / `WORKER` constants. Pull the worker loop (both runners) out into `runAgent()`, which returns
   `{ ok, report, spentUsd }`. One-agent runs keep working through it unchanged. (Pure refactor; run tests stay green.)
2. **`roster.ts`** with the three roles and their policies; `policy.test.ts` cases for Tester and Reviewer.
3. **`orchestrator.ts`**: the graph above. `startRun` gets `team: boolean` (default false until evals say otherwise).
4. **Plan schema** stays in the engine (zod); only `PlanStep`s reach the UI, so `@orca/shared` doesn't change.
5. **Fake model**: scripted planner JSON and per-role replies in `fakeClient.ts`, so `pnpm dev:fake` shows a full team
   run for free.
6. **Desktop/web**: a "Team" checkbox next to Worktree in the idea box, passed through `orca:run-start`. Agent cards
   and plan steps already render; check how three cards and a fix round look.
7. **Evals**: `--team` flag on `pnpm --filter @orca/engine eval`; compare single Builder vs team on the 7 tasks for
   pass rate, cost and turns. Add 1–2 tasks where the bug only shows with a new test (Tester must earn its cost).

## 5. Tests (offline, scripted replies)

- Planner returns bad JSON → one retry → run fails cleanly with a message.
- Happy path: plan → Builder → Tester → Reviewer pass → verify pass → `done`; events show three agents.
- Verify fails → Builder gets the failing output → second round passes.
- Still failing after 2 rounds → `failed` with what's left; branch kept.
- Budget runs out mid-Tester → later agents skipped, report says so.
- Tester tries to edit `src/` → gate denies; Reviewer tries any edit → denied.
- Approvals from different agents carry the right `agentId`; pause/stop work between agents.

## 6. Order of work

1. Refactor `run.ts` into `runAgent()` (no behavior change).
2. Roster + role policies.
3. Orchestrator graph with fake model, engine tests.
4. CLI flag (`fix --team`), one real Haiku run on the test project.
5. Desktop toggle, check end to end in the app.
6. Evals: single vs team baseline. Decide the default from the numbers.

**Done when:** a one-line idea produces a plan, a Builder, a Tester and a Reviewer, a fix loop and a report, with no
second prompt, and the evals show what the team costs against a single Builder.

## 7. Open questions

1. Should the Tester run **before** the Builder (write the failing test first)? Try both in the evals.
2. Reviewer on Opus from the start, since it's one cheap call over a diff?
3. Claude Code runner has no dollar spend: count its turns against the budget share, or skip budgets for it?
4. Parallel Builders (Phase F): split by files from the plan, each on its own worktree branch off the run branch,
   merged in order; a conflict goes back to a Builder, then to the human.
