import type { Message, RunStatus } from "@orca/shared";
import { KIND_TONE, RUN_TONE } from "../lib/tones";
import { cn } from "../lib/utils";
import { OrcaMark } from "./icons";
import type { CardCommon } from "./SubAgentCard";

const DOING: Record<RunStatus, string> = {
  planning: "Planning",
  running: "Orchestrating",
  paused: "Paused",
  needs_human: "Waiting on you",
  done: "Done",
  failed: "Stopped",
};

interface Props extends Omit<CardCommon, "inbox"> {
  status: RunStatus;
  /** A message that just reached Orca. */
  message: Message | undefined;
  /** Only glow when a message comes in: its text is already on the board. */
  quiet?: boolean;
}

/** Orca itself on the board: every agent's work starts from it and is reported back to it. */
export function OrcaHub({ status, message, quiet, sending, focus, onToggleFocus, cardRef }: Props) {
  const live = status === "planning" || status === "running" || status === "needs_human";
  return (
    <div
      className={cn(
        RUN_TONE[status],
        "relative flex flex-col items-center gap-3.5 transition-opacity duration-250",
        focus === "dim" && "opacity-38",
      )}
    >
      <button
        ref={cardRef}
        type="button"
        data-round
        aria-label={`Orca, ${DOING[status]}`}
        aria-pressed={focus === "focus"}
        onClick={onToggleFocus}
        className={cn(
          "hub relative grid size-[92px] place-items-center rounded-full border border-(--tone)/40 bg-[color-mix(in_oklab,var(--tone)_10%,var(--color-card))] text-(--tone) transition-shadow duration-250 [&_svg]:size-10",
          live && "is-live",
          (sending || message) && "shadow-[0_0_0_6px_color-mix(in_oklab,var(--tone)_16%,transparent),0_0_44px_-6px_var(--tone)]",
        )}
      >
        <OrcaMark />
      </button>
      <span className="rounded-sm bg-panel px-1.5 py-1 font-mono text-[10.5px] leading-none whitespace-nowrap text-muted-foreground">{DOING[status]}</span>
      <p
        className={cn(
          KIND_TONE[message?.kind ?? "reply"],
          "pointer-events-none absolute top-[calc(100%+8px)] z-2 line-clamp-2 w-[230px] translate-y-1.5 rounded-lg border border-(--tone)/55 bg-[color-mix(in_oklab,var(--tone)_13%,var(--color-card))] px-2.5 py-1.5 text-center text-xs leading-[1.35] opacity-0 transition-[opacity,transform] duration-300",
          message && !quiet && "translate-y-0 opacity-100",
        )}
        aria-hidden="true"
      >
        {message?.text}
      </p>
    </div>
  );
}
