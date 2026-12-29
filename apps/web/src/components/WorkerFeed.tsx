import { useEffect, useLayoutEffect, useRef, type ReactNode } from "react";
import type { SubAgent } from "@orca/shared";
import { formatClock, formatTokens, initials } from "../lib/labels";
import { cn } from "../lib/utils";
import type { FeedItem } from "../run/feed";
import { ActivityBars, cardClass, CardHead, type CardCommon, type CardState } from "./SubAgentCard";
import { Spinner } from "./ui/spinner";

interface Props extends Pick<CardCommon, "sending" | "cardRef"> {
  sub: SubAgent;
  /** The agent's name: a lone worker is the agent. */
  name: string;
  items: FeedItem[];
  /** When the run started, for the times. */
  startedAt: string;
}

/** An agent with a single worker: everything it does and says, as it happens. */
export function WorkerFeed({ sub, name, items, startedAt, sending, cardRef }: Props) {
  const shown: CardState = sending && sub.state === "working" ? "sending" : sub.state;
  const working = sub.state === "working";
  const start = Date.parse(startedAt);
  const last = items.at(-1);

  // Stays at the newest line, unless the user scrolled up to read.
  const list = useRef<HTMLOListElement>(null);
  const pinned = useRef(true);
  useLayoutEffect(() => {
    const el = list.current;
    if (el && pinned.current) el.scrollTop = el.scrollHeight;
  }, [items, working]);
  useEffect(() => {
    const el = list.current;
    if (!el) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <article
      ref={cardRef}
      className={cn(cardClass(shown, null), "h-full min-h-0 cursor-auto gap-0 overflow-hidden rounded-[18px] bg-card p-0")}
      aria-label={`${name}, ${sub.role}`}
    >
      <div className="flex flex-none items-center gap-4 border-b px-4 py-3 [&>header]:flex-1">
        <CardHead state={sub.state} avatar={initials(name)} name={name} role={sub.role} />
        <span className="flex items-center gap-2.5 font-mono text-[11px] leading-none text-faint tabular-nums">
          {formatTokens(sub.tokens)} tokens
          <ActivityBars active={working} />
        </span>
      </div>
      <ol
        ref={list}
        tabIndex={0}
        aria-label={`What ${name} did`}
        className="flex min-h-0 flex-1 flex-col gap-2 overflow-y-auto px-4 py-4"
        onScroll={(e) => {
          const el = e.currentTarget;
          pinned.current = el.scrollHeight - el.scrollTop - el.clientHeight < 40;
        }}
      >
        {items.map((item) => (
          <Line key={item.seq} item={item} clock={formatClock(Date.parse(item.at) - start)} current={working && item === last} />
        ))}
        {working && last?.kind !== "step" && (
          <Row icon={<Spinner />} className="tone-primary text-muted-foreground">
            {last ? "Thinking…" : sub.activity}
          </Row>
        )}
      </ol>
    </article>
  );
}

function Row({
  icon,
  clock,
  className,
  children,
}: {
  icon?: ReactNode;
  clock?: string;
  className?: string;
  children: ReactNode;
}) {
  return (
    <li
      className={cn(
        "grid flex-none grid-cols-[16px_minmax(0,1fr)_auto] items-baseline gap-x-2.5 text-[13px] leading-[1.55]",
        className,
      )}
    >
      <span className="grid place-items-center self-start pt-[3px] font-mono text-xs leading-[1.2] text-(--tone) [&_svg]:size-3">
        {icon}
      </span>
      <span className="min-w-0 wrap-anywhere">{children}</span>
      <time className="font-mono text-[10.5px] text-faint tabular-nums">{clock}</time>
    </li>
  );
}

function Line({ item, clock, current }: { item: FeedItem; clock: string; current: boolean }) {
  switch (item.kind) {
    case "step":
      return (
        <Row
          icon={current ? <Spinner /> : "✓"}
          clock={clock}
          className={cn("font-mono text-[12.5px]", current ? "tone-primary" : "tone-success text-muted-foreground")}
        >
          <span className="block truncate" title={item.text}>
            {item.text}
          </span>
        </Row>
      );
    case "say":
      return (
        <Row clock={clock} className="py-1">
          {isPlan(item.text) ? "The plan is ready." : <Prose text={item.text} />}
        </Row>
      );
    case "issue":
      return (
        <Row icon="!" clock={clock} className="tone-destructive">
          {item.text}
        </Row>
      );
    case "ask":
      return (
        <Row icon="?" clock={clock} className="tone-warning">
          <Prose text={item.text} />
        </Row>
      );
    case "answer":
      return (
        <Row icon="›" clock={clock} className="tone-warning text-muted-foreground">
          You: {item.text}
        </Row>
      );
    case "orca":
      return (
        <Row icon="›" clock={clock} className="tone-primary text-muted-foreground">
          <span className="line-clamp-4 whitespace-pre-line" title={item.text}>
            Orca: {item.text}
          </span>
        </Row>
      );
  }
}

/** The Planner answers Orca in JSON, which is not for reading. */
function isPlan(text: string): boolean {
  return /^(```(json)?\s*)?\{[\s\S]*"agents"\s*:/.test(text.trim());
}

/** An agent's words, with the `code` and **bold** it writes in shown as such. */
function Prose({ text }: { text: string }) {
  return (
    <span className="whitespace-pre-line">
      {text.split(/(`[^`\n]+`|\*\*[^*\n]+\*\*)/).map((part, i) => {
        if (i % 2 === 0) return part;
        if (part.startsWith("**")) return <b key={i}>{part.slice(2, -2)}</b>;
        return (
          <code key={i} className="rounded-sm bg-background/60 px-1 py-px font-mono text-[12px]">
            {part.slice(1, -1)}
          </code>
        );
      })}
    </span>
  );
}
