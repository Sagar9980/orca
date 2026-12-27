import type {
  BranchChanges,
  ClientCommand,
  CreateRunInput,
  FolderInfo,
  LandAction,
  Project,
  RunEvent,
  RunSummary,
} from "@orca/shared";

/** What the page asks the desktop app to run. */
export interface DesktopRunInput {
  runId: string;
  title: string;
  /** The project folder on this computer. */
  folder: string;
  /** Branch the run starts from. */
  branch: string;
  budgetUsd: number;
  /** false: work live in the folder on its current branch instead of in a worktree. */
  worktree: boolean;
  /** true: a Planner, Builder, Tester and Reviewer instead of a single Builder. */
  team: boolean;
  /** Claude Code's model and effort, used when the run goes to Claude Code. Its defaults when left out. */
  claudeModel?: string;
  effort?: Effort;
}

/** A finished run's branch, orca/run-<runId>, in the project folder. */
export interface RunBranch {
  runId: string;
  folder: string;
  /** The branch the run started from. */
  base: string;
}

/** All the page ever learns about a provider key; the key itself stays in the desktop app. */
export interface KeyStatus {
  /** "saved" in the keychain, "dev" from packages/engine/.env in development, or none. */
  source: "saved" | "dev" | null;
  last4: string | null;
}

/** A model the saved key can call. */
export interface ListedModel {
  id: string;
  name: string;
  /** The engine can budget a run on this id. */
  runnable: boolean;
}

/** Models for one key, and the id the user picked when it is still in the list. */
export interface ModelList {
  models: ListedModel[];
  selected: string | null;
  /** The next run calls this provider's selected model. */
  active: boolean;
}

/** The Claude Code login on this computer. Orca runs agents through it first, before any API key. */
export interface ClaudeLoginStatus {
  signedIn: boolean;
  /** Whether the `claude` program is installed (the SDK's own copy is used otherwise). */
  installed: boolean;
  email: string | null;
  /** "max", "pro", ... */
  plan: string | null;
  detail: string | null;
  /** Models this login can run, with the effort levels each takes. */
  models: ClaudeModel[];
}

export const EFFORTS = ["low", "medium", "high", "xhigh", "max"] as const;
export type Effort = (typeof EFFORTS)[number];

export interface ClaudeModel {
  id: string;
  name: string;
  description: string;
  efforts: Effort[];
}

export interface VersionInfo {
  version: string;
  /** False for a build that isn't signed, which can't replace itself. */
  updatesItself: boolean;
  /** A newer version that installs when Orca quits. */
  ready: string | null;
}

/** What the desktop app's preload script exposes. Absent in a normal browser. */
export interface DesktopBridge {
  /** Opens the system folder picker. Null when the user cancels. */
  chooseFolder(): Promise<FolderInfo | null>;
  inspectFolder(folder: string): Promise<FolderInfo | null>;
  /** Only works on a folder picked with chooseFolder in this session. */
  initGit(folder: string): Promise<FolderInfo>;
  /** The projects and runs kept on this computer. */
  projects(): Promise<Project[]>;
  /** Connects a folder picked with chooseFolder in this session, or finds the project already in it. */
  addProject(folder: string): Promise<{ project: Project; existed: boolean }>;
  /** Forgets the project and its runs, and stops the ones still going. */
  removeProject(id: string): Promise<void>;
  /** Saves a new run; runStart starts it. */
  createRun(projectId: string, input: CreateRunInput): Promise<RunSummary>;
  version(): Promise<VersionInfo>;
  /** Colors the window's own title bar and buttons to match the page. */
  setTheme(theme: "light" | "dark" | "system"): Promise<void>;
  /** Starts Claude Code without a prompt to see who is signed in. Takes a moment; costs nothing. */
  claudeLogin(): Promise<ClaudeLoginStatus>;
  keyStatus(provider: string): Promise<KeyStatus>;
  /** Checks the key with its provider, then stores it encrypted on this computer. */
  saveKey(key: string, provider: string): Promise<KeyStatus>;
  removeKey(provider: string): Promise<KeyStatus>;
  /** Models this key can call, plus the one last picked. */
  models(provider: string): Promise<ModelList>;
  saveModel(provider: string, model: string): Promise<ModelList>;
  /** The next run uses Claude Code again, until a model is picked. */
  clearModel(): Promise<void>;
  /** The run's events so far; none if it never started. */
  runAttach(runId: string): Promise<RunEvent[]>;
  /** Starts a real agent run, unless it is already going. Returns its events so far. */
  runStart(input: DesktopRunInput): Promise<RunEvent[]>;
  runCommand(command: ClientCommand): Promise<void>;
  /** A finished run's commits and diff against the branch it started from. */
  runChanges(input: RunBranch): Promise<BranchChanges>;
  /** Merges, pushes or discards a finished run's branch; the result arrives as a run event. */
  runLand(input: RunBranch, action: LandAction): Promise<void>;
  /** Events of every run in this app; returns a function that stops listening. */
  onRunEvent(listener: (event: RunEvent) => void): () => void;
}

declare global {
  interface Window {
    orca?: DesktopBridge;
  }
}

export const desktop: DesktopBridge | null = window.orca ?? null;

/** Electron's IPC wraps errors as "Error invoking remote method 'x': Error: message". */
export function bridgeError(err: unknown): string {
  const message = err instanceof Error ? err.message : String(err);
  return message.replace(/^Error invoking remote method '[^']+': (?:Error: )?/, "");
}
