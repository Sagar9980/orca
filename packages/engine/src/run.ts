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
import { runClaudeCode, type ClaudeCodeEvent } from "./claudeCode.js";
import { DEFAULT_MODEL } from "./models.js";
import { ROSTER, type Role } from "./roster.js";
import { buildWorker, type ApprovalAnswer, type ApprovalRequest, type WorkerEvent } from "./worker.js";
import { closeWorkspace, openFolder, openWorkspace } from "./workspace.js";

// A run, reported as the same RunEvents the UI already draws. Each agent's work goes through `runAgent`, so the
// orchestrator (Phase E, contexts/orchestrator.md) can run several agents in one run; until then a run is a single
// Builder agent with one worker. The worker pauses before every model call, so Pause takes effect between turns and
// the run continues from its checkpoint.

/** A main agent, the one worker sub-agent that does its work, and the role it plays. */
interface AgentSlot {
  id: string;
  worker: string;
  role: Role;
}

const BUILDER: AgentSlot = { id: "builder", worker: "builder.worker", role: ROSTER.builder };

/** How one agent's work ended. */
interface AgentResult {
  ok: boolean;
  /** The agent's last reply when it finished, else why it stopped. */
  summary: string;
}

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
  /**
   * true (the default): work in a git worktree on a new orca/run-* branch and commit there. false: work live in the
   * project folder on its current branch and leave the changes uncommitted for the user to review.
   */
  worktree?: boolean;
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
    worktree = true,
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
  let wake: (() => void) | null = null;
  /** Open approval requests: request id -> the call's answer. */
  const waiting = new Map<string, (approved: boolean) => void>();

  function emit<T extends RunEvent["type"]>(type: T, payload: Payload<T>) {
    const event = {
      type,
      runId,
      seq: ++seq,
      at: new Date().toISOString(),
      ...payload,
    } as unknown as RunEvent;
    log.push(event);
    onEvent(event);
  }
  const message = (agent: AgentSlot, from: ParticipantId, to: ParticipantId, kind: MessageKind, text: string) =>
    emit("message.sent", {
      message: {
        id: `m${seq + 1}`,
        runId,
        agentId: agent.id,
        from,
        to,
        kind,
        text,
        at: new Date().toISOString(),
      },
    });
  const status = (
    agent: AgentSlot,
    agentStatus: AgentStatus,
    sub: Partial<Pick<SubAgent, "state" | "activity" | "waitingOn">>,
  ) => {
    emit("agent.updated", {
      agentId: agent.id,
      patch: {
        status: agentStatus,
        ...(sub.activity ? { summary: sub.activity } : {}),
      },
    });
    emit("subagent.updated", { subAgentId: agent.worker, patch: sub });
  };
  const plan = (work: PlanStep["status"], report: PlanStep["status"]): PlanStep[] => [
    { id: "work", label: "Work on a branch", status: work },
    { id: "report", label: "Report", status: report },
  ];
  const nudge = () => {
    wake?.();
    wake = null;
  };
  const waitWhilePaused = async () => {
    while (paused && !stopped) await new Promise<void>((resolve) => (wake = resolve));
  };
  /** Open approval request id -> the agent that asked, so the human's answer goes back to its worker. */
  const askedBy = new Map<string, AgentSlot>();

  async function askHuman(agent: AgentSlot, request: ApprovalRequest): Promise<ApprovalAnswer> {
    const answers: ApprovalAnswer = {};
    const asked = request.calls.map(
      (call) =>
        new Promise<void>((resolve) => {
          waiting.set(call.id, (approved) => {
            answers[call.id] = approved;
            resolve();
          });
          askedBy.set(call.id, agent);
          const prompt = `${askText(call.name, call.input)} (${call.reason})`;
          message(agent, agent.worker, HUMAN, "question", prompt);
          emit("human.requested", {
            request: {
              id: call.id,
              runId,
              agentId: agent.id,
              from: agent.worker,
              type: "approval",
              prompt,
              status: "open",
              at: now(),
            },
          });
        }),
    );
    status(agent, "needs_human", {
      state: "needs_human",
      waitingOn: HUMAN,
      activity: "Waiting on you",
    });
    if (!paused) emit("run.updated", { patch: { status: "needs_human" } });
    await Promise.all(asked);
    if (!paused) emit("run.updated", { patch: { status: "running" } });
    status(agent, "working", {
      state: "working",
      waitingOn: null,
      activity: "Continuing",
    });
    return answers;
  }

  /** What the whole run has spent so far, across its agents. */
  let spentUsd = 0;

  /** Adds an agent's card and its worker to the run. */
  function spawnAgent(agent: AgentSlot, name: string, mission: string) {
    emit("agent.spawned", {
      agent: {
        id: agent.id,
        runId,
        name,
        mission,
        status: "working",
        summary: "Reading the code",
      },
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

  /** Runs one agent's worker on `task` in the workspace until it finishes, hits a limit or the run stops. */
  async function runAgent(
    agent: AgentSlot,
    ws: Awaited<ReturnType<typeof openWorkspace>>,
    task: string,
    limits: { maxUsd: number; maxTurns: number },
  ): Promise<AgentResult> {
    const worker = agent.worker;
    const spentBefore = spentUsd;
    let tokens = 0;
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
          spentUsd = spentBefore + event.spentUsd;
          emit("run.spend", { spentUsd });
          emit("subagent.updated", { subAgentId: worker, patch: { tokens } });
          break;
        case "gate":
          if (event.verdict === "allow")
            status(agent, "working", {
              state: "working",
              activity: doingText(event.name, event.input),
            });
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
          status(agent, "working", {
            state: "working",
            activity: `Claude Code (${event.model}) is reading the code`,
          });
          break;
        case "text":
          lastText = event.text;
          message(agent, worker, ORCHESTRATOR, "reply", event.text);
          break;
        case "tool":
          if (event.verdict === "allow")
            status(agent, "working", {
              state: "working",
              activity: doingText(event.name, event.input, root),
            });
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
          emit("subagent.updated", {
            subAgentId: worker,
            patch: { tokens: event.tokens },
          });
          break;
      }
    }

    message(agent, ORCHESTRATOR, worker, "prompt", task);
    try {
      if (runner === "claude-code") {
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
          // Claude Code reports real paths (/private/var on macOS), so compare against the real worktree path.
          onEvent: (event) => onClaudeCodeEvent(fs.realpathSync(ws.root), event),
        });
        const ok = !stopped && result.ok;
        return {
          ok,
          summary: stopped ? "Stopped." : ok ? result.text : `Stopped: ${result.text}`,
        };
      }

      const graph = buildWorker({
        root: ws.root,
        commits: !ws.inPlace,
        model,
        maxTurns: limits.maxTurns,
        maxUsd: limits.maxUsd,
        apiKey,
        policy: agent.role.policy,
        instructions: agent.role.prompt,
        ...(client ? { client } : {}),
      });
      const thread = { configurable: { thread_id: `${runId}/${agent.id}` } };
      let input: Parameters<typeof graph.stream>[0] = {
        messages: [{ role: "user", content: task }],
      };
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
        if (pending.length)
          input = new Command({
            resume: await askHuman(agent, pending[0].value as ApprovalRequest),
          });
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

  async function run() {
    emit("run.started", {
      run: {
        id: runId,
        title,
        status: "running",
        plan: plan("active", "pending"),
        budget: { limitUsd: maxUsd, spentUsd: 0 },
        startedAt: now(),
      },
    });
    let ws: Awaited<ReturnType<typeof openWorkspace>>;
    try {
      ws = worktree ? await openWorkspace(project, runId, branch) : await openFolder(project, branch);
    } catch (err) {
      emit("run.finished", { status: "failed", summary: errorText(err) });
      return;
    }
    emit("run.updated", {
      patch: {
        detail: `on ${ws.branch}`,
        workBranch: ws.branch,
        inPlace: ws.inPlace,
      },
    });
    const agent = BUILDER;
    spawnAgent(agent, agent.role.name, title);
    if (ws.synced) message(agent, ORCHESTRATOR, HUMAN, "reply", ws.synced);
    if (ws.dirty && !ws.inPlace) {
      message(
        agent,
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

    const { ok, summary: said } = await runAgent(agent, ws, task, {
      maxUsd,
      maxTurns,
    });
    // Even a failed or stopped run keeps its changes on the branch.
    // Anything the agent didn't commit itself goes in one last commit named after the task.
    const firstLine = title.split("\n")[0]!.slice(0, 72);
    const kept = ws.inPlace
      ? "Changes are uncommitted in your folder."
      : await closeWorkspace(ws, firstLine).then(
          ({ committed }) => {
            if (committed) return "";
            emit("run.updated", { patch: { workBranch: null } });
            return "No changes.";
          },
          (err) => `Couldn't save the branch: ${errorText(err)}`,
        );
    const summary = `${said} ${kept}`.trim();
    emit("subagent.updated", {
      subAgentId: agent.worker,
      patch: {
        state: ok ? "done" : "issue",
        activity: ok ? "Reported to Orca" : "Stopped",
        waitingOn: null,
      },
    });
    emit("agent.updated", {
      agentId: agent.id,
      patch: { status: ok ? "done" : "issue", summary },
    });
    emit("run.plan_updated", { plan: plan("done", "done") });
    emit("run.finished", { status: ok ? "done" : "failed", summary });
  }

  const done = run().catch((err) => {
    emit("run.finished", { status: "failed", summary: errorText(err) });
  });

  return {
    events: () => [...log],
    done,
    stop() {
      stopped = true;
      stopSignal.abort();
      for (const [, answer] of waiting) answer(false);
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
          emit("run.updated", {
            patch: { status: waiting.size ? "needs_human" : "running" },
          });
          nudge();
          break;
        case "human.respond": {
          const answer = waiting.get(command.requestId);
          if (!answer) return;
          waiting.delete(command.requestId);
          const agent = askedBy.get(command.requestId) ?? BUILDER;
          askedBy.delete(command.requestId);
          emit("human.responded", {
            requestId: command.requestId,
            response: command.response,
          });
          message(agent, HUMAN, agent.worker, "reply", command.response);
          answer(command.response === "Approved");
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
    default:
      return `Allow ${name}?`;
  }
}
