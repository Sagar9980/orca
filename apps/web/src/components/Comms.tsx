import { useState } from "react";
import type { Message, RunState } from "@orca/shared";
import { readPref, writePref } from "../lib/hooks";
import { formatClock, MESSAGE_KIND_LABEL, participantName } from "../lib/labels";
import { KIND_TONE } from "../lib/tones";
import { cn } from "../lib/utils";
import { ArrowIcon, ChevronIcon } from "./icons";
import { Button } from "./ui/button";

interface Props {
  state: RunState;
  messages: Message[];
  focusId: string | null;
  onClearFocus: () => void;
}

const MAX_ROWS = 40;
const OPEN_KEY = "orca-comms-open";

/** The team's messages, docked under the board: one line with the latest, or the log when opened. */
export function Comms({ state, messages, focusId, onClearFocus }: Props) {
  const [open, setOpen] = useState(() => readPref(OPEN_KEY) === "1");
  const start = Date.parse(state.run.startedAt);
  const shown = messages.filter((m) => !focusId || m.from === focusId || m.to === focusId);
  const latest = shown.at(-1);

  const toggle = () => {
    writePref(OPEN_KEY, open ? "0" : "1");
    setOpen(!open);
  };

  return (
    <section className="flex-none border-t text-xs" aria-label="Messages">
      <div className="flex h-9 items-center gap-3 pr-4">
        <button
          type="button"
          className="flex h-full min-w-0 flex-1 items-center gap-2 pl-4 text-left text-muted-foreground hover:text-foreground"
          aria-expanded={open}
          onClick={toggle}
        >
          <span className={cn("flex-none transition-transform [&_svg]:size-2.5", open ? "rotate-90" : "-rotate-90")}>
            <ChevronIcon />
          </span>
          {open || !latest ? (
            <span className="truncate">
              {focusId ? `Messages to and from ${participantName(state, focusId)}` : latest ? "Messages" : "No messages yet"}
            </span>
          ) : (
            // A new key per message, so each one lights up as it arrives.
            <span key={latest.id} className={cn(KIND_TONE[latest.kind], "flex min-w-0 animate-flash items-center gap-2")}>
              <Route state={state} message={latest} />
              <span className="truncate">{latest.text}</span>
            </span>
          )}
        </button>
        {focusId && (
          <Button variant="link" onClick={onClearFocus}>
            Show all
          </Button>
        )}
        <span className="flex-none font-mono text-[10.5px] text-faint tabular-nums">{shown.length}</span>
      </div>
      {open && latest && (
        <ul className="max-h-[min(200px,28vh)] overflow-y-auto pb-2">
          {shown
            .slice(-MAX_ROWS)
            .reverse()
            .map((m) => (
              <li
                key={m.id}
                className={cn(KIND_TONE[m.kind], "flex animate-flash items-baseline gap-2.5 px-4 py-1 leading-[1.5]")}
              >
                <time className="flex-none font-mono text-[10.5px] text-faint tabular-nums">
                  {formatClock(Date.parse(m.at) - start)}
                </time>
                <Route state={state} message={m} />
                <p className="min-w-0 wrap-anywhere whitespace-pre-line text-muted-foreground">{m.text}</p>
              </li>
            ))}
        </ul>
      )}
    </section>
  );
}

/** "Lead → Schema", with a dot in the message's color. */
function Route({ state, message }: { state: RunState; message: Message }) {
  return (
    <span className="inline-flex flex-none items-center gap-1.5 text-foreground [&_svg]:h-2 [&_svg]:w-3 [&_svg]:text-faint">
      <span className="size-1.5 rounded-full bg-(--tone)" title={MESSAGE_KIND_LABEL[message.kind]} />
      <span className="sr-only">{MESSAGE_KIND_LABEL[message.kind]}:</span>
      {participantName(state, message.from)}
      <ArrowIcon />
      {participantName(state, message.to)}
    </span>
  );
}
