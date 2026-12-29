import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { HUMAN, ORCHESTRATOR, teamOf, type Message, type MessageKind, type RunState } from "@orca/shared";
import { edgeKey, participantName } from "../lib/labels";
import { usePrefersReducedMotion } from "../lib/hooks";
import { KIND_TONE } from "../lib/tones";
import { cn } from "../lib/utils";
import { SubAgentCard, type CardCommon } from "./SubAgentCard";
import type { FeedItem } from "../run/feed";
import { HumanCard } from "./HumanCard";
import { OrcaHub } from "./OrcaHub";
import { WorkerFeed } from "./WorkerFeed";

interface Props {
  state: RunState;
  agentId: string;
  /** This team's messages, oldest first. */
  messages: Message[];
  /** What this agent did so far, shown when it has a single worker. */
  feed: FeedItem[];
  focusId: string | null;
  onToggleFocus: (id: string) => void;
  paused: boolean;
  onRespond: (requestId: string, response: string) => void;
}

const SVG_NS = "http://www.w3.org/2000/svg";
const PACKET_MS = 1150;
const INBOX_MS = 2900;
/** Head first, then a fading tail that trails behind it along the path. */
const PACKET_PARTS = [
  { cls: "halo", r: 12, lag: 0 },
  { cls: "t3", r: 2, lag: 0.12 },
  { cls: "t2", r: 2.6, lag: 0.08 },
  { cls: "t1", r: 3.2, lag: 0.04 },
  { cls: "core", r: 4.4, lag: 0 },
];

/** Where cards sit around Orca, as [column, row] on a 3x3 grid: clockwise from the top, by number of cards. */
const [T, TR, R, BR, B, BL, L, TL] = [[2, 1], [3, 1], [3, 2], [3, 3], [2, 3], [1, 3], [1, 2], [1, 1]];
const SLOTS: Record<number, number[][]> = {
  2: [L, R],
  3: [T, BR, BL],
  4: [T, R, B, L],
  5: [T, R, BR, BL, L],
  6: [TL, TR, R, BR, BL, L],
  7: [T, TR, R, BR, BL, L, TL],
  8: [T, TR, R, BR, B, BL, L, TL],
};

interface Box {
  cx: number;
  cy: number;
  w: number;
  h: number;
  /** Orca's circle, which wires leave at its radius. */
  round: boolean;
}

function boxOf(el: HTMLElement, board: DOMRect): Box {
  const r = el.getBoundingClientRect();
  return {
    cx: r.left - board.left + r.width / 2,
    cy: r.top - board.top + r.height / 2,
    w: r.width,
    h: r.height,
    round: el.dataset.round !== undefined,
  };
}

/** Where the line from the box's center in direction (dx, dy) leaves the box, with a small gap. */
function exitPoint(b: Box, dx: number, dy: number): [number, number] {
  if (b.round) {
    const s = (b.w / 2 + 7) / (Math.hypot(dx, dy) || 1);
    return [b.cx + dx * s, b.cy + dy * s];
  }
  const s = Math.min((b.w / 2 + 5) / Math.max(Math.abs(dx), 1e-6), (b.h / 2 + 5) / Math.max(Math.abs(dy), 1e-6));
  return [b.cx + dx * s, b.cy + dy * s];
}

/** A gentle curve from the edge of one card to the edge of the other. */
function wirePath(a: Box, b: Box): string {
  const dx = b.cx - a.cx;
  const dy = b.cy - a.cy;
  const len = Math.hypot(dx, dy) || 1;
  const [x1, y1] = exitPoint(a, dx, dy);
  const [x2, y2] = exitPoint(b, -dx, -dy);
  const bend = Math.min(70, len * 0.17);
  const qx = (x1 + x2) / 2 + (-dy / len) * bend;
  const qy = (y1 + y2) / 2 + (dx / len) * bend;
  const f = (n: number) => n.toFixed(1);
  return `M${f(x1)} ${f(y1)} Q${f(qx)} ${f(qy)} ${f(x2)} ${f(y2)}`;
}

function sameRecord(a: Record<string, string>, b: Record<string, string>) {
  const ka = Object.keys(a);
  return ka.length === Object.keys(b).length && ka.every((k) => a[k] === b[k]);
}

/** Keeps one stable callback ref per id, so refs don't detach and reattach on every render. */
function useRefMap<T extends Element>() {
  const els = useRef(new Map<string, T>());
  const callbacks = useRef(new Map<string, (el: T | null) => void>());
  const refFor = useCallback((id: string) => {
    let cb = callbacks.current.get(id);
    if (!cb) {
      cb = (el) => {
        if (el) els.current.set(id, el);
        else els.current.delete(id);
      };
      callbacks.current.set(id, cb);
    }
    return cb;
  }, []);
  return [els, refFor] as const;
}

export function Board({ state, agentId, messages, feed, focusId, onToggleFocus, paused, onRespond }: Props) {
  const reduce = usePrefersReducedMotion();
  const subs = teamOf(state, agentId);
  const requests = Object.values(state.humanRequests).filter((r) => r.agentId === agentId);
  const hasHuman = requests.length > 0 || messages.some((m) => m.from === HUMAN || m.to === HUMAN);

  // Place "You" right after the first sub-agent that asked, so its wire stays short.
  const team = subs.map((s) => s.id);
  if (hasHuman) {
    const at = requests[0] ? team.indexOf(requests[0].from) : -1;
    team.splice(at >= 0 ? at + 1 : team.length, 0, HUMAN);
  }
  const ids = [ORCHESTRATOR, ...team];
  const idsKey = ids.join(",");
  const present = useMemo(() => new Set(idsKey.split(",")), [idsKey]);

  // Every sub-agent is wired to Orca from the start; other wires appear once two of them have exchanged a message.
  const edges = useMemo(() => {
    const keys = new Set<string>();
    for (const id of present) if (id !== ORCHESTRATOR && id !== HUMAN) keys.add(edgeKey(ORCHESTRATOR, id));
    for (const m of messages) if (present.has(m.from) && present.has(m.to)) keys.add(edgeKey(m.from, m.to));
    return [...keys];
  }, [messages, present]);
  const edgesKey = edges.join(",");

  const boardRef = useRef<HTMLElement>(null);
  const fxRef = useRef<SVGSVGElement>(null);
  const [cardEls, cardRef] = useRefMap<HTMLElement>();
  const [pathEls, pathRef] = useRefMap<SVGPathElement>();
  const [geo, setGeo] = useState<Record<string, string>>({});

  const measure = useCallback(() => {
    const board = boardRef.current;
    if (!board) return;
    const b = board.getBoundingClientRect();
    const next: Record<string, string> = {};
    for (const key of edgesKey ? edgesKey.split(",") : []) {
      const [a, c] = key.split("|");
      const A = cardEls.current.get(a);
      const C = cardEls.current.get(c);
      if (A && C) next[key] = wirePath(boxOf(A, b), boxOf(C, b));
    }
    setGeo((prev) => (sameRecord(prev, next) ? prev : next));
    // The sonar behind the cards spreads from Orca, wherever the layout put it (see .board in index.css).
    const hub = cardEls.current.get(ORCHESTRATOR);
    if (hub) {
      const { cx, cy } = boxOf(hub, b);
      board.style.setProperty("--hub-x", `${cx}px`);
      board.style.setProperty("--hub-y", `${cy}px`);
    }
  }, [edgesKey, cardEls]);

  useLayoutEffect(measure, [measure, idsKey]);

  useEffect(() => {
    const board = boardRef.current;
    if (!board) return;
    const ro = new ResizeObserver(() => measure());
    ro.observe(board);
    cardEls.current.forEach((el) => ro.observe(el));
    document.fonts?.ready.then(() => measure());
    return () => ro.disconnect();
  }, [measure, idsKey, cardEls]);

  // ---- Message animation: sender glows, a packet travels the wire, the receiver shows the message.
  const [sending, setSending] = useState<Record<string, number>>({});
  const [live, setLive] = useState<Record<string, MessageKind>>({});
  const [inbox, setInbox] = useState<Record<string, Message>>({});
  const alive = useRef(true);
  const pausedRef = useRef(paused);
  const timers = useRef(new Set<number>());

  useEffect(() => {
    pausedRef.current = paused;
  }, [paused]);

  useEffect(() => {
    alive.current = true;
    const pending = timers.current;
    return () => {
      alive.current = false;
      pending.forEach((t) => clearTimeout(t));
      pending.clear();
    };
  }, []);

  const later = useCallback((fn: () => void, ms: number) => {
    const t = window.setTimeout(() => {
      timers.current.delete(t);
      if (alive.current) fn();
    }, ms);
    timers.current.add(t);
  }, []);

  const deliver = useCallback(
    (m: Message) => {
      setInbox((prev) => ({ ...prev, [m.to]: m }));
      later(() => setInbox((prev) => {
        if (prev[m.to]?.id !== m.id) return prev;
        const { [m.to]: _gone, ...rest } = prev;
        return rest;
      }), INBOX_MS);
    },
    [later],
  );

  const animatePacket = useCallback(
    (key: string, from: string, kind: MessageKind, done: () => void) => {
      const fx = fxRef.current;
      if (!fx) return done();
      const g = document.createElementNS(SVG_NS, "g");
      g.setAttribute("class", `pk ${KIND_TONE[kind]}`);
      const parts = PACKET_PARTS.map(({ cls, r }) => {
        const c = document.createElementNS(SVG_NS, "circle");
        c.setAttribute("class", cls);
        c.setAttribute("r", String(r));
        c.setAttribute("cx", "-50");
        g.appendChild(c);
        return c;
      });
      fx.appendChild(g);
      const forward = key.split("|")[0] === from;
      let start: number | null = null;
      let last = 0;
      let waited = 0;

      const frame = (ts: number) => {
        if (!alive.current) return g.remove();
        const path = pathEls.current.get(key);
        const len = path?.getTotalLength() ?? 0;
        if (start === null) {
          // The wire for a brand-new edge gets its geometry a frame or two after the message.
          if (!len && waited++ < 30) return void requestAnimationFrame(frame);
          if (!len || !path) {
            g.remove();
            return done();
          }
          start = ts;
          last = ts;
        }
        if (pausedRef.current) start += ts - last;
        last = ts;
        const p = Math.min(1, (ts - start) / PACKET_MS);
        const eased = p < 0.5 ? 2 * p * p : 1 - (-2 * p + 2) ** 2 / 2;
        PACKET_PARTS.forEach(({ lag }, i) => {
          const q = Math.max(0, eased - lag);
          const pt = path!.getPointAtLength((forward ? q : 1 - q) * len);
          parts[i].setAttribute("cx", String(pt.x));
          parts[i].setAttribute("cy", String(pt.y));
        });
        if (p < 1) requestAnimationFrame(frame);
        else {
          g.remove();
          done();
        }
      };
      requestAnimationFrame(frame);
    },
    [pathEls],
  );

  const launch = useCallback(
    (m: Message) => {
      if (!present.has(m.to)) return;
      if (!present.has(m.from) || reduce) return deliver(m);
      const key = edgeKey(m.from, m.to);
      setSending((prev) => ({ ...prev, [m.from]: (prev[m.from] ?? 0) + 1 }));
      setLive((prev) => ({ ...prev, [key]: m.kind }));
      animatePacket(key, m.from, m.kind, () => {
        if (!alive.current) return;
        setSending((prev) => ({ ...prev, [m.from]: Math.max(0, (prev[m.from] ?? 1) - 1) }));
        deliver(m);
        later(() => setLive((prev) => {
          const { [key]: _gone, ...rest } = prev;
          return rest;
        }), 700);
      });
    },
    [present, reduce, deliver, animatePacket, later],
  );

  // Animate only messages that arrive while this board is open, not the history.
  const seen = useRef<Set<string> | null>(null);
  useEffect(() => {
    if (!seen.current) {
      seen.current = new Set(messages.map((m) => m.id));
      return;
    }
    for (const m of messages) {
      if (seen.current.has(m.id)) continue;
      seen.current.add(m.id);
      launch(m);
    }
  }, [messages, launch]);

  // ---- Focus: a clicked card highlights its wires and neighbours.
  const near = useMemo(() => {
    const set = new Set<string>();
    if (!focusId) return set;
    for (const key of edges) {
      const [a, b] = key.split("|");
      if (a === focusId) set.add(b);
      if (b === focusId) set.add(a);
    }
    return set;
  }, [edges, focusId]);

  const focusOf = (id: string): CardCommon["focus"] =>
    !focusId ? null : id === focusId ? "focus" : near.has(id) ? "near" : "dim";

  const isWaiting = (a: string, b: string) =>
    state.subAgents[a]?.waitingOn === b || state.subAgents[b]?.waitingOn === a;

  /** The wire between Orca and a sub-agent that is working. */
  const isBusySpoke = (a: string, b: string) =>
    (a === ORCHESTRATOR || b === ORCHESTRATOR) &&
    !state.run.finishedAt &&
    state.subAgents[a === ORCHESTRATOR ? b : a]?.state === "working";

  const inboxFor = (id: string): CardCommon["inbox"] => {
    const m = inbox[id];
    return m ? { message: m, fromName: participantName(state, m.from) } : undefined;
  };

  // A question must not sit below the fold: bring "You" into view when one opens.
  const openId = requests.find((r) => r.status === "open")?.id;
  useEffect(() => {
    if (openId) cardEls.current.get(HUMAN)?.scrollIntoView({ block: "nearest", behavior: reduce ? "auto" : "smooth" });
  }, [openId, cardEls, reduce]);

  // An agent with one worker shows as Orca and a feed of the work, instead of a ring of cards.
  const solo = subs.length <= 1;

  const renderNode = (id: string) => {
    const common: CardCommon = {
      sending: Boolean(sending[id]),
      // With one worker, messages show up in its feed instead.
      inbox: solo ? undefined : inboxFor(id),
      focus: focusOf(id),
      // Focus picks out some of many wires; there is nothing to pick between with one worker.
      onToggleFocus: () => !solo && onToggleFocus(id),
      cardRef: cardRef(id),
    };
    if (id === ORCHESTRATOR) return <OrcaHub {...common} status={state.run.status} message={inbox[id]} quiet={solo} />;
    if (id === HUMAN) {
      return (
        <HumanCard
          {...common}
          requests={requests}
          askerName={(sid) => participantName(state, sid)}
          onRespond={onRespond}
        />
      );
    }
    const sub = state.subAgents[id];
    return sub ? <SubAgentCard {...common} sub={sub} /> : null;
  };

  const slots = SLOTS[Math.min(team.length, 8)] ?? [];

  return (
    // The board grows past its frame when the cards need more room, and scrolls inside it.
    <div className="min-h-0 flex-1 overflow-x-hidden overflow-y-auto bg-panel">
      <section
        ref={boardRef}
        className={cn(
          "board dot-grid @container relative flex min-h-full flex-col overflow-hidden px-9 py-8 max-[920px]:px-4 max-[920px]:py-6",
          // The feed scrolls by itself, so the board is exactly as tall as its frame.
          solo && "min-[921px]:h-full min-[921px]:min-h-[440px]",
          focusId && "focusing",
        )}
        aria-label="Agent board"
      >
        <svg className="pointer-events-none absolute inset-0 z-0 size-full overflow-visible" aria-hidden="true">
          {edges.map((key) => {
            const [a, b] = key.split("|");
            const cls = ["wire"];
            if (live[key]) cls.push("live", KIND_TONE[live[key]]);
            else if (isBusySpoke(a, b)) cls.push("busy");
            if (isWaiting(a, b)) cls.push("wait");
            if (focusId && (a === focusId || b === focusId)) cls.push("hl");
            return <path key={key} ref={pathRef(key)} d={geo[key] ?? ""} className={cls.join(" ")} />;
          })}
        </svg>
        {solo ? (
          <div className="relative z-1 mx-auto flex min-h-0 w-full max-w-[1240px] flex-1 items-stretch gap-14 max-[920px]:flex-col max-[920px]:gap-8">
            {/* "You" comes in under Orca, so a question doesn't move or shrink the feed. */}
            <div className="flex w-[250px] flex-none flex-col items-center justify-center gap-10 max-[920px]:w-full max-[920px]:gap-6">
              {renderNode(ORCHESTRATOR)}
              {hasHuman && <div className="w-full max-w-[420px]">{renderNode(HUMAN)}</div>}
            </div>
            <div className="min-h-0 min-w-0 flex-1 max-[920px]:h-[440px] max-[920px]:flex-none">
              {subs[0] && (
                <WorkerFeed
                  sub={subs[0]}
                  name={state.agents[agentId]?.name ?? subs[0].name}
                  items={feed}
                  startedAt={state.run.startedAt}
                  sending={Boolean(sending[subs[0].id])}
                  cardRef={cardRef(subs[0].id)}
                />
              )}
            </div>
          </div>
        ) : (
          // A ring of cards with Orca in the middle; on a narrow board Orca leads and the cards follow in rows.
          <div className="relative z-1 grid flex-1 grid-cols-3 grid-rows-3 place-items-center gap-x-[clamp(28px,5cqw,72px)] gap-y-7 @max-[760px]:grid-cols-2 @max-[760px]:grid-rows-none @max-[760px]:gap-x-8 @max-[760px]:gap-y-10 @max-[460px]:grid-cols-1">
            {ids.map((id) => {
              const [col, row] = id === ORCHESTRATOR ? [2, 2] : (slots[team.indexOf(id)] ?? []);
              return (
                <div
                  key={id}
                  className={cn(
                    "min-w-0 @min-[760px]:col-(--col) @min-[760px]:row-(--row)",
                    id === ORCHESTRATOR ? "@max-[760px]:col-span-full" : "w-full max-w-[330px]",
                  )}
                  style={{ "--col": col ?? "auto", "--row": row ?? "auto" } as React.CSSProperties}
                >
                  {renderNode(id)}
                </div>
              );
            })}
          </div>
        )}
        <svg className="pointer-events-none absolute inset-0 z-3 size-full overflow-visible" ref={fxRef} aria-hidden="true" />
      </section>
    </div>
  );
}
