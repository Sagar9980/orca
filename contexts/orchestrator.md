# Plan: many agents on one task (Phase E)

Today a run is one Builder with one worker (`startRun` in `packages/engine/src/run.ts`). This plan turns a run into a
team: Orca plans the task, a Builder makes the change, a Tester proves it, a Reviewer checks it, and Orca verifies the
result against acceptance criteria and sends failures back to the Builder. Phase E in [plan.md](plan.md).

## 1. Decisions

| Question                | Decision                                                                                                | Why                                                                                                  |
| ----------------------- | ------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------- |
| Outer loop              | An orchestrator `StateGraph`: planner → ask → build → test → review → verify → (fix ⟲) → report         | Fixed frame from plan.md; the plan decides which agents run and with what mission.                   |
| Sequential or parallel? | **Sequential first**, all agents in the run's one worktree, one after another                           | No merge conflicts to solve yet. Parallel worktrees + `Send` is Phase F, once the hand-offs work.    |
| What is an agent?       | A role from a roster (config), run with the existing worker (own loop or Claude Code)                   | The worker loop and gate already work; an agent is a worker with a role prompt, a policy and limits. |
| Who judges "done"?      | Orca runs the acceptance checks itself (commands from the plan), plus the Reviewer's verdict            | A command's exit code can't be talked into passing. The model's own "done" is not enough.            |
| Plan output             | JSON in the reply, validated with zod, retried once on bad JSON. No forced tool                         | `tool_choice` any/named returns a 400 on Opus 5.5 (plan.md risk 1).                                  |
| Hand-offs               | Each agent ends with a short report; the next agent gets the task, the plan, prior reports and the diff | Agents don't share message history, so context stays small and each prompt stays cacheable.          |
| Budget                  | One run budget. Each agent gets what's left, capped by a per-role share                                 | A runaway Builder can't leave nothing for the Tester and Reviewer.                                   |
| Retry limit             | Up to 2 fix rounds (Builder → Tester → verify), then report what still fails                            | Each round costs a full pass; past 2 the evals will show if more ever helps.                         |
| Models                  | Per role, default Haiku while developing. Planner and Reviewer are the first to try on Opus             | Measure cost per finished task before moving roles to cheaper models (plan.md).                      |
| Events                  | Same `RunEvent`s. One `agent.spawned` per role, one worker sub-agent each; plan steps are the phases    | The model, reducer and UI already draw many agents and sub-agents.                                   |
| Questions to the human  | Promises, like worker approvals, not `interrupt()`                                                      | Workers already wait inside a node; neither resumes after a crash until the SQLite checkpointer (F). |

## 2. Roster

Roles live in `packages/engine/src/roster.ts`, as config, not code paths.

| Role     | Job                                                                           | Gate policy                                                     |
| -------- | ----------------------------------------------------------------------------- | --------------------------------------------------------------- |
| Planner  | Look around, then reply with the plan as JSON.                                | Read-only, like the Reviewer.                                   |
| Builder  | Make the change. Commit each step.                                            | Today's policy.                                                 |
| Tester   | Write or extend tests for the acceptance criteria, run them, report failures. | Edits only test files (`test/`, `*.test.*`, `*_test.*`, ...).   |
| Reviewer | Read the run's diff against the criteria; reply `pass` or a list of issues.   | Read-only: no edits, only read-only commands (`git diff`, ...). |

Each role has: `name`, `prompt` (added to the worker's system prompt), `policy` (a function wrapping `decide`),
`maxTurns`, `budgetShare`. A per-role `model` comes later, once the evals can say which roles a cheaper model handles. Role policies are enforced in the gate (and `decideClaudeTool` for Claude Code),
never only in the prompt.

## 3. The orchestrator graph

```
START → planner → ask? → builder → tester? → reviewer? → verify ──pass──> report → END
                                                         │ fail, fix rounds < 2
                                                         └──> builder (with the failures)
```

Built in `packages/engine/src/orchestrator.ts` (`runTeam`), driven by `startRun({ team: true })` in `run.ts`. State:
`plan`, `answers`, `reports` (per agent, per round), `round`, `checks`, `failures`, `outcome`. Any node can set
`outcome` (stopped, out of budget, Builder didn't finish), which goes straight to the report.

- **planner**: a short worker run as the read-only `Planner` (analyze and plan in one): look at the repo, then reply
  with JSON `{ summary, agents: [{ role, mission }], criteria: [{ text, command? }], questions }`. A plan may skip the
  Tester or Reviewer. A bad plan gets one more try, told what was wrong.
- **ask**: the plan's questions as `decision` HumanRequests; skipped when there are none.
- **build / test / review**: `runAgent(role, mission, context)`. Spawns the agent on first use, reuses its card on
  later rounds.
- **verify**: run each criterion's command through the gate in the worktree; pass = all exit 0 and Reviewer says pass.
- **report**: the Builder's summary and how many checks passed, or what still fails; then `closeWorkspace` as today.

Agents run outside the orchestrator graph's async context. Otherwise LangGraph counts each worker graph as a subgraph,
and the worker's pause between turns throws `GraphInterrupt` up through the orchestrator.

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
4. CLI flag (`fix --team`, plus `--fake` and `--runner claude-code`), one real run on the test project. Done
   2026-12-11 on Claude Code (Opus 5.5): all four agents ran, 4 of 4 checks passed in the first round.
5. Desktop toggle, check end to end in the app. Done 2026-12-11: a Team box in the composer (off by default), saved
   on the run (`team` column, migration 0003); a fake team run in the app went from the plan's question to a passed
   check.
6. Evals: single vs team baseline. Decide the default from the numbers. Done 2026-12-11 on Claude Code (Opus 5.5),
   7 tasks once each (`eval --runner claude-code`, with and without `--team`):

   | Setup     | Passed | Tokens per task | Seconds per task |
   | --------- | ------ | --------------- | ---------------- |
   | One agent | 7/7    | 132k            | 15               |
   | Team      | 7/7    | 323k            | 54               |

   The team costs about 2.4x the tokens and 3.6x the time for the same result, so **one agent stays the default** and
   the team is opt-in. The tasks are too easy to tell the two apart; the team needs harder tasks (several files, a
   vague request) to earn its cost, and a Haiku run for dollar numbers. Claude Code's "turns" count agent replies.

**Done when:** a one-line idea produces a plan, a Builder, a Tester and a Reviewer, a fix loop and a report, with no
second prompt, and the evals show what the team costs against a single Builder.

## 7. Open questions

1. Should the Tester run **before** the Builder (write the failing test first)? Try both in the evals.
2. Reviewer on Opus from the start, since it's one cheap call over a diff?
3. Claude Code runner has no dollar spend: count its turns against the budget share, or skip budgets for it?
4. Parallel Builders (Phase F): split by files from the plan, each on its own worktree branch off the run branch,
   merged in order; a conflict goes back to a Builder, then to the human.
