import { useMemo, useState } from "react";
import { teamOf, type Agent, type RunState } from "@orca/shared";
import { AGENT_STATUS_LABEL, formatTokens } from "../lib/labels";
import { useTweenedNumber } from "../lib/hooks";
import { AGENT_TONE } from "../lib/tones";
import type { FeedItem } from "../run/feed";
import { Board } from "./Board";
import { Comms } from "./Comms";
import { Badge } from "./ui/badge";

interface Props {
  state: RunState;
  agent: Agent;
  feed: FeedItem[];
  /** The run's only agent: the page's header and the feed already say what the title bar would. */
  alone: boolean;
  paused: boolean;
  onRespond: (requestId: string, response: string) => void;
}

/** The selected agent: a slim title bar, the board filling the space, and the messages docked under it. */
export function Stage({ state, agent, feed, alone, paused, onRespond }: Props) {
  const [focusId, setFocusId] = useState<string | null>(null);
  const subs = teamOf(state, agent.id);
  const messages = useMemo(
    () => state.messages.filter((m) => m.agentId === agent.id),
    [state.messages, agent.id],
  );
  const tokens = useTweenedNumber(subs.reduce((n, s) => n + s.tokens, 0));

  return (
    <section className="flex min-h-0 min-w-0 flex-1 flex-col" aria-label={agent.name}>
      {!alone && (
        <div className="flex h-11 flex-none items-center gap-2.5 border-b px-4">
          <h2 className="flex-none font-display text-[15px] leading-none font-bold tracking-[-0.01em]">{agent.name}</h2>
          <Badge tone={AGENT_TONE[agent.status]}>{AGENT_STATUS_LABEL[agent.status]}</Badge>
          <p className="min-w-0 flex-1 truncate text-[12.5px] text-muted-foreground" title={agent.mission}>
            {agent.mission}
          </p>
          <span className="flex-none font-mono text-[11px] leading-none text-faint tabular-nums">
            {subs.length > 1 && <span className="max-[780px]:hidden">{subs.length} sub-agents · </span>}
            {formatTokens(tokens)} tokens
          </span>
        </div>
      )}

      <Board
        state={state}
        agentId={agent.id}
        messages={messages}
        feed={feed}
        focusId={focusId}
        onToggleFocus={(id) => setFocusId((cur) => (cur === id ? null : id))}
        paused={paused}
        onRespond={onRespond}
      />

      <Comms state={state} messages={messages} focusId={focusId} onClearFocus={() => setFocusId(null)} />
    </section>
  );
}
