import { openHumanRequests, type PlanStepStatus, type RunState } from "@orca/shared";
import { AGENT_STATUS_LABEL } from "../lib/labels";
import { AGENT_TONE } from "../lib/tones";
import { cn } from "../lib/utils";

interface Props {
  state: RunState;
  selectedId: string | undefined;
  onSelect: (agentId: string) => void;
}

/** One segment of the plan bar; the active one fills back and forth. */
const STEP: Record<PlanStepStatus, string> = {
  pending: "bg-border",
  done: "bg-primary/55",
  active:
    "animate-fill bg-[linear-gradient(90deg,var(--color-primary)_50%,var(--color-border)_50%)] bg-size-[200%_100%]",
};

/** The orchestrator's plan and its agents, in a narrow column (a strip above the board on small windows). */
export function AgentRail({ state, selectedId, onSelect }: Props) {
  const agents = Object.values(state.agents);
  const requests = openHumanRequests(state);
  const first = requests[0];
  const { plan } = state.run;
  const done = plan.filter((s) => s.status === "done").length;
  const current = plan.find((s) => s.status === "active") ?? (done === plan.length ? plan.at(-1) : undefined);

  return (
    <aside className="flex w-[212px] flex-none flex-col gap-3 overflow-y-auto border-r px-2.5 py-3 max-[920px]:w-full max-[920px]:gap-2 max-[920px]:border-r-0 max-[920px]:border-b max-[920px]:py-2">
      <section className="px-1.5" aria-label="Orchestrator">
        <div className="flex items-baseline justify-between gap-2 text-[12px] leading-none">
          <h2 className="font-semibold">Orchestrator</h2>
          <span className="flex-none font-mono text-[10.5px] text-faint tabular-nums">
            {done}/{plan.length}
          </span>
        </div>
        <ol className="mt-1.5 flex gap-[3px]">
          {plan.map((step) => (
            <li key={step.id} title={step.label} className={cn("h-[3px] flex-1 rounded-full", STEP[step.status])}>
              <span className="sr-only">
                {step.label}: {step.status}
              </span>
            </li>
          ))}
        </ol>
        {current && <p className="mt-1.5 truncate text-[11.5px] leading-[1.3] text-muted-foreground">{current.label}</p>}
      </section>

      {first && (
        <button
          className="flex items-center gap-2 rounded-md border border-warning/45 bg-warning/10 px-2 py-1.5 text-left text-xs"
          type="button"
          onClick={() => onSelect(first.agentId)}
        >
          <span className="size-1.5 flex-none animate-beacon rounded-full bg-warning" />
          <span className="min-w-0 truncate">
            <b className="font-semibold">{state.agents[first.agentId]?.name}</b> needs you
            {requests.length > 1 && ` (+${requests.length - 1})`}
          </span>
        </button>
      )}

      <ul className="flex flex-col gap-px max-[920px]:flex-row max-[920px]:gap-1 max-[920px]:overflow-x-auto max-[920px]:[scrollbar-width:none]" aria-label="Agents">
        {agents.map((agent) => {
          const active = agent.status === "working" && !state.run.finishedAt;
          return (
            <li key={agent.id} className="max-[920px]:flex-[0_0_168px]">
              <button
                className={cn(
                  AGENT_TONE[agent.status],
                  "grid w-full grid-cols-[8px_minmax(0,1fr)_auto] items-center gap-x-2 rounded-md px-1.5 py-1.5 text-left transition-colors hover:bg-panel aria-pressed:bg-card",
                )}
                type="button"
                aria-pressed={agent.id === selectedId}
                title={agent.summary}
                onClick={() => onSelect(agent.id)}
              >
                <span
                  className={cn(
                    "relative size-[7px] rounded-full bg-(--tone) after:absolute after:inset-0 after:rounded-full after:border after:border-(--tone) after:opacity-0",
                    active && "after:animate-ring",
                  )}
                />
                <span className="truncate text-[13px] leading-[1.3] font-medium">{agent.name}</span>
                <span className="font-mono text-[10px] leading-none text-(--tone)">
                  {AGENT_STATUS_LABEL[agent.status]}
                </span>
                <span className="col-span-2 col-start-2 truncate text-[11.5px] leading-[1.35] text-muted-foreground">
                  {agent.summary}
                </span>
              </button>
            </li>
          );
        })}
      </ul>
    </aside>
  );
}
