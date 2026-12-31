import { useEffect, useMemo, useState } from "react";
import { openHumanRequests, type Project, type RunState, type RunSummary } from "@orca/shared";
import { AgentRail } from "../components/AgentRail";
import { ReviewPanel } from "../components/ReviewPanel";
import { Boot } from "../components/Boot";
import { Badge } from "../components/ui/badge";
import { Button } from "../components/ui/button";
import { BranchIcon, MenuIcon, PauseIcon, PlayIcon } from "../components/icons";
import { Stage } from "../components/Stage";
import { desktop } from "../lib/desktop";
import { useNow } from "../lib/hooks";
import { formatClock } from "../lib/labels";
import { RUN_TONE } from "../lib/tones";
import { cn } from "../lib/utils";
import { Link, navigate } from "../router";
import { rerun, showRunStatus, takeStartOnOpen, willStartOnOpen } from "../projects/store";
import { createDemoSource } from "../run/demoSource";
import { createDesktopSource } from "../run/desktopSource";
import { useRun } from "../run/useRun";
import { claudePick } from "./Composer";
import { useShell } from "./context";

const STATUS_TEXT: Record<string, string> = {
  running: "Running",
  planning: "Planning",
  needs_human: "Needs you",
  paused: "Paused",
  done: "Done",
  failed: "Failed",
};

/** Agents that are at work or have a question open, in the order they started. */
function busyAgents(state: RunState): string[] {
  const asking = new Set(openHumanRequests(state).map((r) => r.agentId));
  return Object.values(state.agents)
    .filter((a) => (a.status !== "done" && a.status !== "queued") || asking.has(a.id))
    .map((a) => a.id);
}

/** Long enough for an agent's last message to reach Orca before the board moves on. */
const FOLLOW_MS = 1500;

/** "/p/:slug/r/:runId" — the full-size agent workspace for one run. */
export function Workspace({ project, run }: { project: Project; run: RunSummary }) {
  const shell = useShell();
  const [startError, setStartError] = useState<string | null>(null);
  const [rerunning, setRerunning] = useState(false);
  const [copied, setCopied] = useState(false);
  // In the desktop app, with the project's folder on this computer, a real agent works on it. Anywhere else the
  // run plays the example team. One source per run.
  const folder = desktop ? project.folder : null;
  const source = useMemo(
    () =>
      desktop && folder
        ? createDesktopSource(
            desktop,
            {
              runId: run.id,
              title: run.title,
              folder,
              branch: run.branch,
              budgetUsd: run.budgetUsd,
              worktree: run.worktree !== false,
              team: run.team === true,
              ...claudePick(),
            },
            setStartError,
          )
        : createDemoSource(),
    [run.id, folder],
  );
  useEffect(() => () => source.close?.(), [source]);
  const { state, feeds, send } = useRun(source);
  // A run the user just created starts by itself; one reopened later waits for Start, so a page view spends nothing.
  const autoStart = useMemo(() => Boolean(folder) && willStartOnOpen(run.id), [run.id, folder]);
  useEffect(() => {
    if (autoStart && takeStartOnOpen(run.id)) send({ type: "run.create", idea: run.title });
  }, [autoStart, send]);
  // Keep the run list in step with a real run. The demo leaves it alone.
  const liveStatus = state?.run.status;
  useEffect(() => {
    if (folder && liveStatus && liveStatus !== run.status) showRunStatus(project.id, run.id, liveStatus);
  }, [folder, liveStatus]);

  // Uncommitted work in the project, checked before a run starts: the agent works from the last commit.
  const [changes, setChanges] = useState(0);
  useEffect(() => {
    if (!desktop || !folder || state) return;
    let live = true;
    desktop.inspectFolder(folder).then((info) => live && setChanges(info?.changes ?? 0), () => {});
    return () => {
      live = false;
    };
  }, [folder, Boolean(state)]);
  const [selectedId, setSelectedId] = useState<string | null>(null);

  const live = state?.run;
  const finished = Boolean(live?.finishedAt);
  const paused = live?.status === "paused";
  const now = useNow(1000, Boolean(live) && !finished && !paused);
  const status = live?.status ?? "planning";

  const rerunFailed = () => {
    setRerunning(true);
    void rerun(project.id, run)
      .then((created) => navigate(`/p/${project.slug}/r/${created.id}`))
      .catch((err: unknown) => {
        shell.toast(err instanceof Error ? err.message : "Couldn't rerun.", "error");
        setRerunning(false);
      });
  };

  const agent = state && ((selectedId && state.agents[selectedId]) || Object.values(state.agents)[0]);
  // A run with one Builder has no list of agents to show. A team starts with one agent too, but more are coming.
  const alone = Boolean(folder) && run.team !== true;
  // The board follows the work: when the agent on it is finished, it moves to the next busy one. Picking an agent
  // that isn't busy holds the board there, until a busy one is picked.
  const [held, setHeld] = useState(false);
  const busy = state && !finished ? busyAgents(state) : [];
  const next = !held && agent && !busy.includes(agent.id) ? busy[0] : undefined;
  useEffect(() => {
    if (!next) return;
    const timer = setTimeout(() => setSelectedId(next), FOLLOW_MS);
    return () => clearTimeout(timer);
  }, [next]);
  const select = (id: string) => {
    setSelectedId(id);
    setHeld(!busy.includes(id));
  };

  return (
    <div className={cn("flex min-h-0 flex-1 flex-col", paused && "paused")}>
      <header className="flex h-14 flex-none items-center gap-4 border-b pr-4 pl-5 max-[780px]:h-auto max-[780px]:min-h-14 max-[780px]:flex-wrap max-[780px]:gap-x-2.5 max-[780px]:gap-y-2 max-[780px]:px-3 max-[780px]:py-2">
        <Button
          variant="ghost"
          size="icon"
          className="hidden max-[780px]:inline-flex"
          onClick={shell.openDrawer}
          aria-label="Open sidebar"
        >
          <MenuIcon />
        </Button>
        <div className="flex min-w-0 flex-1 items-center gap-2 text-[13.5px]">
          <Link
            to={`/p/${project.slug}`}
            className="flex-none rounded-md px-1 py-0.5 text-muted-foreground no-underline hover:bg-card hover:text-foreground"
          >
            {project.name}
          </Link>
          <span aria-hidden="true" className="text-faint">
            /
          </span>
          <h1 title={run.title} className="min-w-0 truncate font-display text-[14.5px] leading-[1.2] font-[650]">
            {run.title}
          </h1>
          <Badge
            tone={RUN_TONE[status]}
            className="px-2 py-[5px] text-[10.5px] tracking-[0.06em] before:size-1.5 before:rounded-full before:bg-current"
          >
            {STATUS_TEXT[status]}
          </Badge>
        </div>
        {live && (
          <div className="flex flex-none items-center gap-4 font-mono text-xs leading-none whitespace-nowrap text-muted-foreground tabular-nums max-[780px]:order-3 max-[780px]:w-full [&_b]:font-medium [&_b]:text-foreground [&_svg]:size-3 [&_svg]:text-faint [&>span]:inline-flex [&>span]:items-center [&>span]:gap-[5px]">
            {live.workBranch ? (
              <button
                type="button"
                title={
                  live.inPlace
                    ? "The agent works live in your folder on this branch; its changes are left uncommitted. Click to copy the name."
                    : `Orca's branch, made from ${run.branch}. Its changes are here. Click to copy the name.`
                }
                className="inline-flex items-center gap-[5px] hover:text-foreground"
                onClick={() => {
                  void navigator.clipboard?.writeText(live.workBranch!).then(() => setCopied(true));
                  setTimeout(() => setCopied(false), 1500);
                }}
              >
                <BranchIcon />
                <b>{copied ? "Copied" : live.workBranch}</b>
                <span className="text-faint">{live.inPlace ? "in your folder" : `from ${run.branch}`}</span>
              </button>
            ) : (
              <span title={`Started from ${run.branch}`}>
                <BranchIcon />
                <b>{run.branch}</b>
                {live.workBranch === null && !live.landed && <span className="text-faint">no changes</span>}
              </span>
            )}
            <span className="max-[960px]:hidden! max-[780px]:inline-flex!">
              Elapsed <b>{formatClock((live.finishedAt ? Date.parse(live.finishedAt) : now) - Date.parse(live.startedAt))}</b>
            </span>
          </div>
        )}
        {live && finished && folder && status === "failed" && (
          <Button variant="outline" className="h-8" disabled={rerunning} onClick={rerunFailed}>
            <PlayIcon />
            {rerunning ? "Rerunning…" : "Rerun"}
          </Button>
        )}
        {live && finished && !folder && (
          <Button variant="outline" className="h-8" onClick={() => send({ type: "run.create", idea: run.title })}>
            <PlayIcon />
            Replay
          </Button>
        )}
        {live && !finished && (
          <Button
            variant="outline"
            className="h-8"
            onClick={() => send({ type: paused ? "run.resume" : "run.pause", runId: live.id })}
          >
            {paused ? <PlayIcon /> : <PauseIcon />}
            {paused ? "Resume" : "Pause"}
          </Button>
        )}
      </header>
      {!folder && (
        <p className="flex-none border-b bg-warning/7 px-5 py-[7px] text-[12.5px] text-muted-foreground max-[780px]:px-4">
          Example agents:{" "}
          {desktop ? `${project.name}'s folder isn't on this computer` : "agents run in the desktop app"}, so this run
          plays a sample team instead of working on {project.name}.
        </p>
      )}
      {state && agent ? (
        <div className="flex min-h-0 flex-1 max-[920px]:flex-col">
          {!alone && <AgentRail state={state} selectedId={agent.id} onSelect={select} />}
          <div className="flex min-h-0 min-w-0 flex-1 flex-col">
            {folder && finished && !live?.inPlace && (live?.workBranch || live?.landed) && (
              <div className="max-h-[45%] flex-none overflow-y-auto border-b">
                <ReviewPanel run={state.run} branch={{ runId: run.id, folder, base: run.branch }} />
              </div>
            )}
            <Stage
              key={agent.id}
              state={state}
              agent={agent}
              feed={feeds[agent.id] ?? []}
              alone={alone}
              paused={paused}
              onRespond={(requestId, response) => send({ type: "human.respond", runId: state.run.id, requestId, response })}
            />
          </div>
        </div>
      ) : (
        <div className="min-h-0 flex-1 overflow-y-auto p-5 max-[780px]:p-4">
          {folder ? (
            <Boot className="min-h-[50vh] gap-3.5 font-sans [&_b]:font-medium [&_b]:text-foreground [&_p]:max-w-[520px] [&_p]:leading-[1.55]">
              {state || (autoStart && !startError) ? (
                <p>{state?.run.summary ?? "Starting…"}</p>
              ) : (
                <>
                  {run.team && (
                    <p>
                      A team will take this on: a Planner plans it, then a Builder makes the change, a Tester checks it
                      and a Reviewer reads it. Orca runs the plan's checks and sends failures back to the Builder.
                    </p>
                  )}
                  {run.worktree === false ? (
                    <p>
                      {run.team ? "The team" : "A Builder agent"} will work live in your {project.name} folder on{" "}
                      <b>{run.branch}</b>, without a worktree. You'll see its changes as it makes them, and they're left
                      uncommitted for you to review. It edits files and runs commands on its own, asks you before
                      installing new packages or going online, and never opens .env files.
                    </p>
                  ) : (
                    <p>
                      {run.team ? "The team" : "A Builder agent"} will work on {project.name} in a worktree on its own{" "}
                      <b>orca/run-*</b> branch, made from <b>{run.branch}</b>. Your folder isn't touched. It edits files
                      and runs commands on its own, asks you before installing new packages or going online, and never
                      opens .env files.
                    </p>
                  )}
                  {changes > 0 && run.worktree !== false && (
                    <p className="rounded-lg border border-warning/45 bg-warning/10 px-3.5 py-2.5 text-left text-sm">
                      You have {changes} uncommitted {changes === 1 ? "change" : "changes"} in {project.name}. The agent
                      starts from your last commit, so it won't see {changes === 1 ? "it" : "them"}. Commit first if
                      the task depends on {changes === 1 ? "it" : "them"}.
                    </p>
                  )}
                  <Button
                    size="lg"
                    onClick={() => {
                      setStartError(null);
                      send({ type: "run.create", idea: run.title });
                    }}
                  >
                    <PlayIcon />
                    Start run
                  </Button>
                </>
              )}
              {startError && <p className="text-destructive">{startError}</p>}
            </Boot>
          ) : (
            <Boot className="min-h-[50vh]">Starting agents…</Boot>
          )}
        </div>
      )}
    </div>
  );
}
