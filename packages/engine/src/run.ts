import Anthropic from "@anthropic-ai/sdk";
import { Command } from "@langchain/langgraph";
import {
  HUMAN,
  ORCHESTRATOR,
  type AgentStatus,
  type ClientCommand,
  type MessageKind,
  type ParticipantId,
  type PlanStep,
  type RunEvent,
  type SubAgent,
} from "@orca/shared";
import fs from "node:fs";
import path from "node:path";
import { BrowserSession, type BrowserOptions } from "./browser.js";
import { afterBrowsing } from "./browserPolicy.js";
import { claudeEfforts, runClaudeCode, type ClaudeCodeEvent, type Effort } from "./claudeCode.js";
import { DEFAULT_MODEL } from "./models.js";
import { runTeam, type AgentResult, type CheckResult, type Phase, type PlanQuestion } from "./orchestrator.js";
import { decide, type Policy } from "./policy.js";
import { readOnlyCommand, ROSTER, type Role } from "./roster.js";
import { runShell } from "./tools.js";
import { buildWorker, type ApprovalAnswer, type ApprovalRequest, type WorkerEvent } from "./worker.js";
import { closeWorkspace, openFolder, openWorkspace, type Workspace } from "./workspace.js";

// A run, reported as the same RunEvents the UI already draws. Each agent's work goes through `runAgent`. A plain run
// is a single Builder; a team run (`team: true`) is a Planner, Builder, Tester and Reviewer driven by the orchestrator
// (orchestrator.ts, contexts/orchestrator.md). Workers pause before every model call, so Pause takes effect between
// turns and the run continues from its checkpoint.

/** A main agent, the one worker sub-agent that does its work, and the role it plays. */
interface AgentSlot {
  id: string;
  worker: string;
  role: Role;
}

const slot = (role: Role): AgentSlot => ({ id: role.id, worker: `${role.id}.worker`, role });
const BUILDER = slot(ROSTER.builder);

/** Below this an agent can't finish a single turn, so it isn't started. */
const MIN_AGENT_USD = 0.002;

/** The plan steps a team run shows, by phase. */
const PHASE_LABELS: Record<Phase, string> = {
  plan: "Plan the work",
  builder: "Build",
  tester: "Test",
  reviewer: "Review",
  verify: "Verify",
  report: "Report",
};

export interface StartRunOptions {
  runId: string;
  /** The user's task, in their own words. */
  title: string;
  /** Project folder on this computer; must be in a git repo. */
  project: string;
  /** Branch to start from; the repo's current HEAD when left out. */
  branch?: string;
  model?: string;
  maxUsd: number;
  maxTurns?: number;
  /**
   * "claude-code" runs the user's own Claude Code (signed in with `claude auth login`) as the worker; "loop" runs
   * Orca's own worker graph on an API key. Defaults to "loop".
   */
  runner?: "loop" | "claude-code";
  /** Claude Code only: which of its models to run, and how hard it thinks. Its own defaults when left out. */
  claudeModel?: string;
  effort?: Effort;
  /**
   * true (the default): work in a git worktree on a new orca/run-* branch and commit there. false: work live in the
   * project folder on its current branch and leave the changes uncommitted for the user to review.
   */
  worktree?: boolean;
  /**
   * true: a Planner plans the task, then a Builder, Tester and Reviewer work on it in turn, and failed checks go back
   * to the Builder. false (the default): one Builder does the whole task.
   */
  team?: boolean;
  /**
   * true: the Builder gets Orca's web browser, closed with the run. Works on every model, but only with the
   * "loop" runner for now. Tests pass options for a hidden window and a throwaway profile.
   */
  browser?: boolean | BrowserOptions;
  /** The user's key for `model`'s provider. Never put in events, prompts or logs. */
  apiKey?: string;
  /** Pass `fakeClient()` to try runs without spending anything. */
  client?: Anthropic;
  onEvent: (event: RunEvent) => void;
}

export interface RunHandle {
  /** Pause, resume and answers to approval requests. */
  send(command: ClientCommand): void;
  /** Ends the run at the next safe point; open approvals count as denied. */
  stop(): void;
  /** Everything emitted so far, for a window that attaches late. */
  events(): RunEvent[];
  done: Promise<void>;
}

type Payload<T extends RunEvent["type"]> = Omit<Extract<RunEvent, { type: T }>, "type" | "runId" | "seq" | "at">;

export function startRun(options: StartRunOptions): RunHandle {
  const {
    runId,
    title,
    project,
    branch,
    model = DEFAULT_MODEL,
    maxUsd,
    maxTurns = 30,
    runner = "loop",
    claudeModel,
    effort,
    worktree = true,
    team = false,
    browser = false,
    apiKey,
    client,
    onEvent,
  } = options;
  const log: RunEvent[] = [];
  let seq = 0;
  let paused = false;
  let stopped = false;
  /** Ends a Claude Code worker mid-turn; Orca's own loop checks `stopped` between turns instead. */
  const stopSignal = new AbortController();
  /** One browser for the whole run, so a fix round finds its tabs again. Starts when a page is first opened. */
  const session = browser
    ? new BrowserSession({ askSignIn, ...(typeof browser === "object" ? browser : {}) })
    : undefined;
  /** Pages the Builder read can reach the others through its work and reports, so all of them get the stricter rules. */
  const careful = (policy: Policy) => (session ? afterBrowsing(policy, () => session.browsed) : policy);
  let wake: (() => void) | null = null;
  /** Open human requests: request id -> its answer; null when the run stopped first. */
  const waiting = new Map<string, (response: string | null) => void>();
  /** Open request id -> whose team it belongs to and who gets the answer. */
  const askedBy = new Map<string, { agent: AgentSlot; to: ParticipantId }>();

  function emit<T extends RunEvent["type"]>(type: T, payload: Payload<T>) {
    const event = { type, runId, seq: ++seq, at: new Date().toISOString(), ...payload } as unknown as RunEvent;
    log.push(event);
    onEvent(event);
  }
  const message = (agent: AgentSlot, from: ParticipantId, to: ParticipantId, kind: MessageKind, text: string) =>
    emit("message.sent", {
      message: { id: `m${seq + 1}`, runId, agentId: agent.id, from, to, kind, text, at: new Date().toISOString() },
    });
  const status = (
    agent: AgentSlot,
    agentStatus: AgentStatus,
    sub: Partial<Pick<SubAgent, "state" | "activity" | "waitingOn">>,
  ) => {
    emit("agent.updated", {
      agentId: agent.id,
      patch: { status: agentStatus, ...(sub.activity ? { summary: sub.activity } : {}) },
    });
    emit("subagent.updated", { subAgentId: agent.worker, patch: sub });
  };
  const nudge = () => {
    wake?.();
    wake = null;
  };
  const waitWhilePaused = async () => {
    while (paused && !stopped) await new Promise<void>((resolve) => (wake = resolve));
  };

  /** Shows a human request and resolves with the answer, or null when the run stops first. */
  function request(agent: AgentSlot, to: ParticipantId, id: string, show: () => void): Promise<string | null> {
    return new Promise((resolve) => {
      if (stopped) return resolve(null);
      waiting.set(id, resolve);
      askedBy.set(id, { agent, to });
      show();
    });
  }

  /** Waits on the human with the run marked as such; `asWorker` also marks the agent's worker as waiting. */
  async function waitOnHuman<T>(agent: AgentSlot, asWorker: boolean, answers: Promise<T>): Promise<T> {
    if (asWorker) status(agent, "needs_human", { state: "needs_human", waitingOn: HUMAN, activity: "Waiting on you" });
    if (!paused) emit("run.updated", { patch: { status: "needs_human" } });
    const result = await answers;
    if (!paused) emit("run.updated", { patch: { status: "running" } });
    if (asWorker) status(agent, "working", { state: "working", waitingOn: null, activity: "Continuing" });
    return result;
  }

  /** Approval cards for tool calls. From a worker, or from Orca itself (`asWorker` false) for a check it runs. */
  async function askHuman(agent: AgentSlot, ask: ApprovalRequest, asWorker = true): Promise<ApprovalAnswer> {
    const from = asWorker ? agent.worker : ORCHESTRATOR;
    const asked = ask.calls.map(async (call) => {
      const prompt = `${askText(call.name, call.input)} (${call.reason})`;
      const response = await request(agent, from, call.id, () => {
        message(agent, from, HUMAN, "question", prompt);
        emit("human.requested", {
          request: { id: call.id, runId, agentId: agent.id, from, type: "approval", prompt, status: "open", at: now() },
        });
      });
      return [call.id, response === "Approved"] as const;
    });
    return Object.fromEntries(await waitOnHuman(agent, asWorker, Promise.all(asked)));
  }

  /** The browser waits on this while the user signs in by hand. Only the Builder has the browser. */
  let signIns = 0;
  async function askSignIn(site: string): Promise<boolean> {
    const id = `${runId}-signin${++signIns}`;
    const call = { id, name: "browser_sign_in", input: { site }, reason: "agents never see your password" };
    return (await askHuman(BUILDER, { calls: [call] }))[id] === true;
  }

  /** The plan's questions, as decision cards from Orca. A stopped run takes the recommended answer. */
  async function askDecisions(agent: AgentSlot, questions: PlanQuestion[]): Promise<string[]> {
    const asked = questions.map((q, i) => {
      const id = `${runId}-q${i + 1}`;
      return request(agent, ORCHESTRATOR, id, () => {
        message(agent, ORCHESTRATOR, HUMAN, "question", q.prompt);
        emit("human.requested", {
          request: {
            id,
            runId,
            agentId: agent.id,
            from: ORCHESTRATOR,
            type: "decision",
            prompt: q.prompt,
            ...(q.options?.length ? { options: q.options } : {}),
            ...(q.recommended ? { recommended: q.recommended } : {}),
            status: "open",
            at: now(),
          },
        });
      }).then((answer) => answer ?? q.recommended ?? "");
    });
    return waitOnHuman(agent, false, Promise.all(asked));
  }

  /** What the whole run has spent so far, across its agents. */
  let spentUsd = 0;
  /** Tokens per worker so far, so an agent that runs again in a fix round adds to its count. */
  const workerTokens = new Map<string, number>();

  /** Adds an agent's card and its worker to the run. */
  function spawnAgent(agent: AgentSlot, mission: string) {
    emit("agent.spawned", {
      agent: { id: agent.id, runId, name: agent.role.name, mission, status: "working", summary: "Reading the code" },
    });
    emit("subagent.spawned", {
      subAgent: {
        id: agent.worker,
        agentId: agent.id,
        name: "Worker",
        role: runner === "claude-code" ? "Claude Code" : model,
        state: "working",
        activity: "Reading the code",
        waitingOn: null,
        tokens: 0,
      },
    });
  }

  /** Marks an agent's card done, or as an issue, with what it reported. */
  function finishAgent(agent: AgentSlot, ok: boolean, summary: string) {
    emit("subagent.updated", {
      subAgentId: agent.worker,
      patch: { state: ok ? "done" : "issue", activity: ok ? "Reported to Orca" : "Stopped", waitingOn: null },
    });
    emit("agent.updated", { agentId: agent.id, patch: { status: ok ? "done" : "issue", summary } });
  }

  /** Runs one agent's worker on `task` in the workspace until it finishes, hits a limit or the run stops. */
  async function runAgent(
    agent: AgentSlot,
    ws: Workspace,
    task: string,
    limits: { maxUsd: number; maxTurns: number },
  ): Promise<AgentResult> {
    const worker = agent.worker;
    const spentBefore = spentUsd;
    const tokensBefore = workerTokens.get(worker) ?? 0;
    let tokens = tokensBefore;
    let turnText = "";
    let lastText = "";

    function onWorkerEvent(event: WorkerEvent) {
      switch (event.kind) {
        case "text":
          turnText += event.text;
          break;
        case "turn":
          if (turnText.trim()) {
            lastText = turnText.trim();
            message(agent, worker, ORCHESTRATOR, "reply", lastText);
          }
          turnText = "";
          tokens += event.usage.input + event.usage.cacheRead + event.usage.cacheWrite + event.usage.output;
          workerTokens.set(worker, tokens);
          spentUsd = spentBefore + event.spentUsd;
          emit("run.spend", { spentUsd });
          emit("subagent.updated", { subAgentId: worker, patch: { tokens } });
          break;
        case "gate":
          if (event.verdict === "allow")
            status(agent, "working", { state: "working", activity: doingText(event.name, event.input) });
          else
            message(
              agent,
              worker,
              ORCHESTRATOR,
              "issue",
              `Not run: ${doingText(event.name, event.input)}. ${event.reason}`,
            );
          break;
        case "limit":
        case "stopped":
          message(agent, worker, ORCHESTRATOR, "issue", event.detail);
          break;
      }
    }

    function onClaudeCodeEvent(root: string, event: ClaudeCodeEvent) {
      switch (event.kind) {
        case "started":
          status(agent, "working", { state: "working", activity: `Claude Code (${event.model}) is reading the code` });
          break;
        case "text":
          lastText = event.text;
          message(agent, worker, ORCHESTRATOR, "reply", event.text);
          break;
        case "tool":
          if (event.verdict === "allow")
            status(agent, "working", { state: "working", activity: doingText(event.name, event.input, root) });
          else
            message(
              agent,
              worker,
              ORCHESTRATOR,
              "issue",
              `Not run: ${doingText(event.name, event.input, root)}. ${event.reason}`,
            );
          break;
        case "tokens":
          // Claude Code counts from 0 in each session.
          tokens = tokensBefore + event.tokens;
          workerTokens.set(worker, tokens);
          emit("subagent.updated", { subAgentId: worker, patch: { tokens } });
          break;
      }
    }

    message(agent, ORCHESTRATOR, worker, "prompt", task);
    try {
      if (runner === "claude-code") {
        // The user's pick wins. Otherwise the role's own, so the Planner and Reviewer think less here too, but only on
        // a model that takes an effort setting.
        const roleEffort = agent.role.effort;
        const chosen =
          effort ?? (roleEffort && (await claudeEfforts(claudeModel)).includes(roleEffort) ? roleEffort : undefined);
        const result = await runClaudeCode({
          root: ws.root,
          task,
          maxTurns: limits.maxTurns,
          commits: !ws.inPlace,
          ask: async (call) => (await askHuman(agent, { calls: [call] }))[call.id] === true,
          waitWhilePaused,
          signal: stopSignal.signal,
          policy: agent.role.policy,
          instructions: agent.role.prompt,
          ...(claudeModel ? { model: claudeModel } : {}),
          ...(chosen ? { effort: chosen } : {}),
          // Claude Code reports real paths (/private/var on macOS), so compare against the real worktree path.
          onEvent: (event) => onClaudeCodeEvent(fs.realpathSync(ws.root), event),
        });
        const ok = !stopped && result.ok;
        return { ok, summary: stopped ? "Stopped." : ok ? result.text : `Stopped: ${result.text}` };
      }

      const graph = buildWorker({
        root: ws.root,
        commits: !ws.inPlace,
        model,
        maxTurns: limits.maxTurns,
        maxUsd: limits.maxUsd,
        apiKey,
        policy: careful(agent.role.policy),
        instructions: agent.role.prompt,
        ...(agent.role.effort ? { effort: agent.role.effort } : {}),
        // The other roles only read or test the project; one agent at a time acts on the web.
        ...(session && agent.role.id === "builder" ? { browser: session } : {}),
        ...(client ? { client } : {}),
      });
      const thread = { configurable: { thread_id: `${runId}/${agent.id}` } };
      let input: Parameters<typeof graph.stream>[0] = { messages: [{ role: "user", content: task }] };
      while (!stopped) {
        const stream = await graph.stream(input, {
          ...thread,
          streamMode: "custom",
          interruptBefore: ["model"],
          recursionLimit: limits.maxTurns * 3 + 5,
        });
        for await (const event of stream) onWorkerEvent(event as WorkerEvent);

        const snapshot = await graph.getState(thread);
        const pending = snapshot.tasks.flatMap((t) => t.interrupts);
        if (pending.length) input = new Command({ resume: await askHuman(agent, pending[0].value as ApprovalRequest) });
        else if (snapshot.next.includes("model")) {
          await waitWhilePaused();
          input = null;
        } else break;
      }
      const { stopReason, limit } = (await graph.getState(thread)).values;
      const ok = !stopped && !limit && stopReason === "end_turn";
      const why = stopped ? "Stopped." : limit ? `Stopped at the ${limit} limit.` : ok ? "" : `Stopped: ${stopReason}.`;
      return { ok, summary: ok ? lastText : why };
    } catch (err) {
      const summary = errorText(err);
      message(agent, worker, ORCHESTRATOR, "issue", summary);
      return { ok: false, summary };
    }
  }

  /** The orchestrator runs the team; the Planner's card is already up. */
  async function runTeamOf(ws: Workspace, task: string, planner: AgentSlot): Promise<AgentResult> {
    const spawned = new Set([planner.id]);
    /** Agents that have run once, so a fix round can say it is going again. */
    const ran = new Set<string>();
    // Only the steps run.started showed; the rest come from the plan.
    let steps: PlanStep[] = (["plan", "report"] as const).map((id) => ({
      id,
      label: PHASE_LABELS[id],
      status: id === "plan" ? "active" : "pending",
    }));
    let checkCount = 0;
    /** Check commands the human approved, asked once each rather than every round. */
    const approvedChecks = new Set<string>();

    return runTeam(
      {
        async runAgent(role, mission, brief) {
          const agent = slot(ROSTER[role]);
          await waitWhilePaused();
          if (stopped) return { ok: false, summary: "Stopped." };
          // Each agent gets what's left of the run's budget, capped by its role's share, so one can't use it all.
          const cap = Math.min(maxUsd - spentUsd, maxUsd * agent.role.budgetShare);
          if (runner !== "claude-code" && cap < MIN_AGENT_USD) {
            const summary = `The budget ran out before the ${agent.role.name} could start: spent $${spentUsd.toFixed(4)} of $${maxUsd}.`;
            // The Planner's card is up before it runs; a card that is up always gets an end.
            if (spawned.has(agent.id)) finishAgent(agent, false, summary);
            return { ok: false, skipped: true, summary };
          }
          if (!spawned.has(agent.id)) {
            spawned.add(agent.id);
            spawnAgent(agent, mission);
          } else if (ran.has(agent.id))
            status(agent, "working", { state: "working", waitingOn: null, activity: "Working on it again" });
          ran.add(agent.id);
          const result = await runAgent(agent, ws, brief, {
            maxUsd: cap,
            maxTurns: Math.min(agent.role.maxTurns, maxTurns),
          });
          // The Planner's reply is the plan's JSON; its card gets the plan's summary once the plan is read.
          finishAgent(agent, result.ok, role === "planner" && result.ok ? "Wrote the plan." : result.summary);
          return result;
        },
        ask: (questions) => askDecisions(planner, questions),
        async check(criteria) {
          const results: CheckResult[] = [];
          for (const criterion of criteria) {
            await waitWhilePaused();
            if (stopped) break;
            const command = criterion.command!;
            let decision = careful(decide)(ws.root, "run_command", { command });
            // The commands come from the Planner's reply, so one that could change anything is the human's call.
            if (decision.verdict === "allow" && !readOnlyCommand(command) && !approvedChecks.has(command))
              decision = { verdict: "ask", reason: "a check from the plan" };
            if (decision.verdict === "ask") {
              const id = `${runId}-check${++checkCount}`;
              const call = { id, name: "run_command", input: { command }, reason: decision.reason };
              const approved = (await askHuman(BUILDER, { calls: [call] }, false))[id];
              if (approved) approvedChecks.add(command);
              decision = approved
                ? { verdict: "allow", reason: "" }
                : { verdict: "deny", reason: "Denied by the human." };
              await waitWhilePaused();
              if (stopped) break;
            }
            const ran =
              decision.verdict === "allow"
                ? await runShell(ws.root, command, stopSignal.signal)
                : { ok: false, text: `Not run: ${decision.reason}` };
            results.push({ criterion, ok: ran.ok, output: ran.text });
            message(
              BUILDER,
              ORCHESTRATOR,
              HUMAN,
              ran.ok ? "reply" : "issue",
              `${ran.ok ? "Passed" : "Failed"}: ${criterion.text} (\`${command}\`)`,
            );
          }
          return results;
        },
        planned(phases, summary) {
          if (summary) emit("agent.updated", { agentId: planner.id, patch: { summary } });
          steps = phases.map(
            (id) => steps.find((s) => s.id === id) ?? { id, label: PHASE_LABELS[id], status: "pending" as const },
          );
          emit("run.plan_updated", { plan: steps });
        },
        progress(phase, state) {
          steps = steps.map((s) => (s.id === phase ? { ...s, status: state } : s));
          emit("run.plan_updated", { plan: steps });
        },
        stopped: () => stopped,
      },
      { task, baseCommit: ws.base },
    );
  }

  async function run() {
    emit("run.started", {
      run: {
        id: runId,
        title,
        status: "running",
        plan: team
          ? [
              { id: "plan", label: PHASE_LABELS.plan, status: "active" },
              { id: "report", label: PHASE_LABELS.report, status: "pending" },
            ]
          : [
              { id: "work", label: "Work on a branch", status: "active" },
              { id: "report", label: "Report", status: "pending" },
            ],
        budget: { limitUsd: maxUsd, spentUsd: 0 },
        startedAt: now(),
      },
    });
    let ws: Workspace;
    try {
      if (session && runner === "claude-code") throw new Error("The browser doesn't work with Claude Code yet.");
      ws = worktree ? await openWorkspace(project, runId, branch) : await openFolder(project, branch);
    } catch (err) {
      emit("run.finished", { status: "failed", summary: errorText(err) });
      return;
    }
    emit("run.updated", { patch: { detail: `on ${ws.branch}`, workBranch: ws.branch, inPlace: ws.inPlace } });
    // The first agent's card is up before Orca says anything, since every message belongs to an agent's team.
    const first = team ? slot(ROSTER.planner) : BUILDER;
    spawnAgent(first, team ? "Plan the work" : title);
    if (ws.synced) message(first, ORCHESTRATOR, HUMAN, "reply", ws.synced);
    if (ws.dirty && !ws.inPlace) {
      message(
        first,
        ORCHESTRATOR,
        HUMAN,
        "issue",
        "You have uncommitted changes. The agent started from your last commit, so it can't see them.",
      );
    }
    // A fresh checkout has no installed packages; say which were brought over, so the agent doesn't
    // reinstall them or go looking.
    const task = ws.copied.length
      ? `${title}\n\nAlready in place from the project (not in git): ${ws.copied.join(", ")}.`
      : title;

    let ok: boolean;
    let said: string;
    try {
      ({ ok, summary: said } = team
        ? await runTeamOf(ws, task, first)
        : await runAgent(BUILDER, ws, task, { maxUsd, maxTurns }));
    } catch (err) {
      ok = false;
      said = errorText(err);
    }
    // Even a failed or stopped run keeps its changes on the branch.
    // Anything the agents didn't commit themselves goes in one last commit named after the task.
    const firstLine = title.split("\n")[0]!.slice(0, 72);
    const kept = ws.inPlace
      ? "Changes are uncommitted in your folder."
      : await closeWorkspace(ws, firstLine).then(
          ({ committed }) => {
            if (committed) return "";
            emit("run.updated", { patch: { workBranch: null } });
            return "No changes.";
          },
          (err) => {
            // The work may still be in the worktree, but the run didn't end the way it reports.
            ok = false;
            return `Couldn't save the branch: ${errorText(err)}`;
          },
        );
    const summary = `${said} ${kept}`.trim();
    if (!team) {
      finishAgent(BUILDER, ok, summary);
      emit("run.plan_updated", {
        plan: [
          { id: "work", label: "Work on a branch", status: "done" },
          { id: "report", label: "Report", status: "done" },
        ],
      });
    }
    emit("run.finished", { status: ok ? "done" : "failed", summary });
  }

  const done = run()
    .catch((err) => {
      emit("run.finished", { status: "failed", summary: errorText(err) });
    })
    .finally(() => session?.close());

  return {
    events: () => [...log],
    done,
    stop() {
      stopped = true;
      stopSignal.abort();
      void session?.close();
      for (const [requestId, answer] of waiting) {
        emit("human.cancelled", { requestId });
        answer(null);
      }
      waiting.clear();
      askedBy.clear();
      nudge();
    },
    send(command) {
      switch (command.type) {
        case "run.pause":
          if (paused) return;
          paused = true;
          emit("run.updated", { patch: { status: "paused" } });
          break;
        case "run.resume":
          if (!paused) return;
          paused = false;
          emit("run.updated", { patch: { status: waiting.size ? "needs_human" : "running" } });
          nudge();
          break;
        case "human.respond": {
          const answer = waiting.get(command.requestId);
          if (!answer) return;
          waiting.delete(command.requestId);
          const asked = askedBy.get(command.requestId) ?? { agent: BUILDER, to: BUILDER.worker };
          askedBy.delete(command.requestId);
          emit("human.responded", { requestId: command.requestId, response: command.response });
          message(asked.agent, HUMAN, asked.to, "reply", command.response);
          answer(command.response);
          break;
        }
      }
    },
  };
}

const now = () => new Date().toISOString();

function errorText(err: unknown): string {
  if (err instanceof Anthropic.AuthenticationError) return "The Anthropic API key was rejected.";
  if (err instanceof Anthropic.RateLimitError) return "Still rate limited after retries. Try again later.";
  if (err instanceof Anthropic.APIError) return `The API returned an error: ${err.message}`;
  return err instanceof Error ? err.message : String(err);
}

function str(input: unknown, key: string): string {
  const value = (input as Record<string, unknown> | null)?.[key];
  return typeof value === "string" ? value : "";
}

/** What the worker is doing, for its activity line. `root` shortens Claude Code's absolute paths. */
function doingText(name: string, input: unknown, root?: string): string {
  const file = () => (root ? path.relative(root, str(input, "file_path")) : str(input, "file_path"));
  switch (name) {
    case "Read":
      return `Reading ${file()}`;
    case "Grep":
      return `Searching for ${str(input, "pattern")}`;
    case "Glob":
      return `Listing ${str(input, "pattern")}`;
    case "Edit":
    case "MultiEdit":
      return `Editing ${file()}`;
    case "Write":
      return `Writing ${file()}`;
    case "Bash":
      return `Running ${str(input, "command")}`;
    case "WebFetch":
      return `Opening ${str(input, "url")}`;
    case "WebSearch":
      return `Searching the web for ${str(input, "query")}`;
    case "read_file":
      return `Reading ${str(input, "path")}`;
    case "list_files":
      return `Listing ${str(input, "path") || "."}`;
    case "search":
      return `Searching for ${str(input, "pattern")}`;
    case "edit_file":
      return `${str(input, "old_string") ? "Editing" : "Creating"} ${str(input, "path")}`;
    case "run_command":
      return `Running ${str(input, "command")}`;
    case "browser_open":
      return `Opening ${str(input, "url")}`;
    case "browser_read":
    case "browser_scroll":
    case "browser_screenshot":
      return "Reading a web page";
    case "browser_extract":
      return "Collecting data from a web page";
    case "browser_tabs":
      return "Looking at its browser tabs";
    case "browser_sign_in":
      return "Waiting for you to sign in";
    case "browser_click":
      return "Clicking on a web page";
    case "browser_type":
      return "Filling in a web page";
    default:
      return name;
  }
}

/** The question on an approval card. */
function askText(name: string, input: unknown): string {
  switch (name) {
    case "run_command":
    case "Bash":
      return `Run \`${str(input, "command")}\`?`;
    case "Edit":
    case "MultiEdit":
      return `Edit ${str(input, "file_path")}?`;
    case "Write":
      return `Write ${str(input, "file_path")}?`;
    case "WebFetch":
      return `Open ${str(input, "url")}?`;
    case "WebSearch":
      return `Search the web for "${str(input, "query")}"?`;
    case "edit_file":
      return `${str(input, "old_string") ? "Edit" : "Create"} ${str(input, "path")}?`;
    case "browser_open":
      return `Open ${str(input, "url")}?`;
    // What is clicked or sent is in the policy's reason, which the card shows next.
    case "browser_click":
      return "Click on the web page?";
    case "browser_sign_in":
      return `Sign in to ${str(input, "site")} in Orca's Chrome window, then approve?`;
    case "browser_type":
      return `Type "${str(input, "text")}" and press Enter on the web page?`;
    default:
      return `Allow ${name}?`;
  }
}
