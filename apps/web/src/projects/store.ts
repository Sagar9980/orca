import { useSyncExternalStore } from "react";
import type { CreateRunInput, FolderInfo, Project, RunStatus, RunSummary } from "@orca/shared";
import { api } from "../lib/api";
import { bridgeError, desktop } from "../lib/desktop";

// The user's projects and runs, shared by the sidebar, start screens and workspace. In the desktop app they are on
// this computer, with no account; in a browser they come from the server.

/** A call to the desktop app, with Electron's wrapping taken off its errors. */
const local = <T,>(call: Promise<T>): Promise<T> =>
  call.catch((err: unknown) => {
    throw new Error(bridgeError(err));
  });

interface State {
  projects: Project[];
  loaded: boolean;
  error: string | null;
}

let state: State = { projects: [], loaded: false, error: null };
const listeners = new Set<() => void>();
const set = (patch: Partial<State>) => {
  state = { ...state, ...patch };
  listeners.forEach((l) => l());
};
const subscribe = (l: () => void) => {
  listeners.add(l);
  return () => listeners.delete(l);
};

export function useProjects(): State {
  return useSyncExternalStore(subscribe, () => state);
}

let inflight: Promise<void> | null = null;
/** Bumped by resetProjects, so a refresh that was already running can't write its results afterwards. */
let generation = 0;

export function refreshProjects(): Promise<void> {
  if (inflight) return inflight;
  const gen = generation;
  const list = desktop
    ? local(desktop.projects())
    : api<{ projects: Project[] }>("/api/projects").then(({ projects }) => projects);
  const request: Promise<void> = list
    .then((projects) => {
      if (gen === generation) set({ projects, loaded: true, error: null });
    })
    .catch((err: Error) => {
      if (gen === generation) set({ loaded: true, error: err.message });
    })
    .finally(() => {
      if (inflight === request) inflight = null;
    });
  inflight = request;
  return request;
}

/** Forget everything, e.g. after sign-out, so the next user never sees the last one's projects. */
export function resetProjects() {
  generation++;
  inflight = null;
  set({ projects: [], loaded: false, error: null });
}

export const findProject = (slug: string) => state.projects.find((p) => p.slug === slug);

/** Connects a folder the user picked in the desktop app, or finds the project already in it (`existed`). */
export async function addLocalProject(folder: FolderInfo): Promise<{ project: Project; existed: boolean }> {
  if (!desktop) throw new Error("Folders can only be added from the Orca desktop app.");
  const added = await local(desktop.addProject(folder.path));
  set({ projects: [added.project, ...state.projects.filter((p) => p.id !== added.project.id)] });
  return added;
}

export async function removeProject(id: string): Promise<void> {
  if (desktop) await local(desktop.removeProject(id));
  else await api(`/api/projects/${encodeURIComponent(id)}`, { method: "DELETE" });
  set({ projects: state.projects.filter((p) => p.id !== id) });
}

/**
 * Another attempt at a run that failed. The finished run keeps its event log and its branch; the desktop app
 * will not start that same run again, so this is a new run with the same idea, branch, budget, worktree and team.
 */
export function rerun(projectId: string, run: RunSummary): Promise<RunSummary> {
  return startRun(projectId, {
    title: run.title,
    branch: run.branch,
    budgetUsd: run.budgetUsd,
    worktree: run.worktree,
    team: run.team,
  });
}

/**
 * Runs the user just asked for in this window. Their page starts them as soon as it opens, so there is no
 * second Start click. Reopening a run later, or after a reload, never starts it.
 */
const startOnOpen = new Set<string>();

/** True while `runId` is waiting for its page to start it. */
export const willStartOnOpen = (runId: string) => startOnOpen.has(runId);

/** Claims the start for `runId`, once: true only for the first caller. */
export const takeStartOnOpen = (runId: string) => startOnOpen.delete(runId);

export async function startRun(projectId: string, input: CreateRunInput): Promise<RunSummary> {
  const run = desktop
    ? await local(desktop.createRun(projectId, input))
    : (
        await api<{ run: RunSummary }>(`/api/projects/${encodeURIComponent(projectId)}/runs`, {
          method: "POST",
          body: input,
        })
      ).run;
  startOnOpen.add(run.id);
  set({
    projects: state.projects.map((p) => (p.id === projectId ? { ...p, runs: [run, ...p.runs] } : p)),
  });
  return run;
}

/**
 * Shows how a run is going (running, needs you, done, failed...) in the run list. The desktop app saves it with the
 * run's events; runs in a browser are the demo and aren't saved.
 */
export function showRunStatus(projectId: string, runId: string, status: RunStatus) {
  set({
    projects: state.projects.map((p) =>
      p.id === projectId ? { ...p, runs: p.runs.map((r) => (r.id === runId ? { ...r, status } : r)) } : p,
    ),
  });
}
