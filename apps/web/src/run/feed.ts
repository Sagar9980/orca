import { HUMAN, ORCHESTRATOR, type RunEvent, type RunState } from "@orca/shared";

/** One line of what an agent did: a step it took, something it said, or a question and its answer. */
export interface FeedItem {
  seq: number;
  at: string;
  kind: "step" | "say" | "issue" | "ask" | "answer" | "orca";
  text: string;
}

/** Each agent's lines, oldest first, by agent id. The run's state only keeps a worker's latest step. */
export type Feeds = Record<string, FeedItem[]>;

/** Steps that only say the worker is going again after an answer. */
const FILLER = new Set(["Continuing", "Working on it again"]);

/** The feeds after `event`; `state` is the run after it. */
export function addToFeeds(feeds: Feeds, event: RunEvent, state: RunState): Feeds {
  if (event.type === "run.started") return {};
  let agentId: string | undefined;
  let kind: FeedItem["kind"] = "step";
  let text = "";
  if (event.type === "subagent.updated") {
    if (event.patch.state !== "working" || !event.patch.activity || FILLER.has(event.patch.activity)) return feeds;
    agentId = state.subAgents[event.subAgentId]?.agentId;
    text = event.patch.activity;
  } else if (event.type === "message.sent") {
    const m = event.message;
    agentId = m.agentId;
    text = m.text;
    if (m.from === HUMAN) kind = "answer";
    else if (m.to === HUMAN) kind = m.kind === "question" ? "ask" : "orca";
    else if (m.from === ORCHESTRATOR) {
      // The first prompt is the task, which the page already shows. Later ones send work back.
      if (!feeds[agentId]) return feeds;
      kind = "orca";
    } else kind = m.kind === "issue" ? "issue" : "say";
  }
  if (!agentId || !text) return feeds;
  return { ...feeds, [agentId]: [...(feeds[agentId] ?? []), { seq: event.seq, at: event.at, kind, text }] };
}
