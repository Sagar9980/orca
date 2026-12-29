import { useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type SyntheticEvent } from "react";
import { DEFAULT_RUN_BUDGET_USD, type Project } from "@orca/shared";
import { Notice } from "../auth/ui";
import { ArrowUpIcon, BranchIcon, CaretIcon, CheckIcon, ModelIcon, PlusIcon } from "../components/icons";
import { Spinner } from "../components/ui/spinner";
import { cn } from "../lib/utils";
import { bridgeError, desktop, EFFORTS, type ClaudeLoginStatus, type Effort, type ListedModel } from "../lib/desktop";
import { readPref, writePref } from "../lib/hooks";
import { navigate, useLocation } from "../router";
import { startRun } from "../projects/store";
import { Menu, MenuHead, MenuItem, MenuNote, MenuSeparator, Popover } from "./Popover";
import { ProjectGlyph, ProjectMenu } from "./ProjectMenu";

interface Props {
  projects: Project[];
  project: Project | undefined;
  onSelectProject: (project: Project) => void;
}

type OpenMenu = "project" | "branch" | "model" | null;

/** Providers the desktop app can store a key for. Labels are the menu headings. */
const MODEL_PROVIDERS = [
  { id: "anthropic", label: "Anthropic" },
  { id: "grok", label: "Grok" },
  { id: "openai", label: "OpenAI" },
] as const;

interface ModelGroup {
  id: string;
  label: string;
  models: ListedModel[];
  selected: string | null;
  active: boolean;
  error: string | null;
}

const CLAUDE_MODEL_PREF = "orca-claude-model";
const CLAUDE_EFFORT_PREF = "orca-claude-effort";

/** This page's latest pick; the prefs only carry it over a reload, when storage works. */
const picked: { model: string | null; effort: string | null } = { model: null, effort: null };

/** The Claude Code model and effort picked in the composer, sent with a run that goes to Claude Code. */
export function claudePick(): { claudeModel?: string; effort?: Effort } {
  const model = picked.model ?? readPref(CLAUDE_MODEL_PREF);
  const effort = (picked.effort ?? readPref(CLAUDE_EFFORT_PREF)) as Effort | null;
  return {
    ...(model ? { claudeModel: model } : {}),
    ...(effort && EFFORTS.includes(effort) ? { effort } : {}),
  };
}

/** A setting under the text box: project, branch. */
const chip =
  "inline-flex h-[30px] max-w-full items-center gap-[7px] rounded-[9px] border bg-panel px-2.5 text-[12.5px] text-foreground hover:border-border-strong aria-expanded:border-primary [&_svg]:size-[13px] [&_svg]:shrink-0 [&_svg]:text-muted-foreground [&>svg:last-child:not(:first-child)]:size-2.5 [&>svg:last-child:not(:first-child)]:text-faint";
const chipText = "min-w-0 truncate";

/** A chip with a checkbox, for the composer's on/off choices. */
function ToggleChip({ label, on, title, onToggle }: { label: string; on: boolean; title: string; onToggle(): void }) {
  return (
    <button
      className={cn(chip, "[&_svg]:text-primary-foreground")}
      type="button"
      role="switch"
      aria-checked={on}
      title={title}
      onClick={onToggle}
    >
      <span
        className={cn(
          "grid size-[15px] place-items-center rounded-[4px] border border-border-strong [&_svg]:size-[11px]!",
          on && "border-primary bg-primary",
        )}
        aria-hidden="true"
      >
        {on && <CheckIcon />}
      </span>
      <span className={chipText}>{label}</span>
    </button>
  );
}

/** "What should Orca build?" box. Starting a run creates it on the server and opens its workspace. */
export function Composer({ projects, project, onSelectProject }: Props) {
  const [draft, setDraft] = useState("");
  const [branch, setBranch] = useState(project?.defaultBranch ?? "main");
  const [branches, setBranches] = useState<string[]>([]);
  // Worktree (the default): the agent works in a separate copy on its own orca/run-* branch. Off: it works live in
  // the project folder on the branch the folder is on, and leaves its changes there uncommitted.
  const [worktree, setWorktree] = useState(() => readPref("orca-worktree") !== "off");
  // Team: a Planner, Builder, Tester and Reviewer take the run on instead of a single Builder. Off by default until
  // the evals show what a team costs against one Builder.
  const [team, setTeam] = useState(() => readPref("orca-team") === "on");
  /** The branch the project folder is on now; a run without a worktree works on it. */
  const [current, setCurrent] = useState<string | null>(null);
  const [menu, setMenu] = useState<OpenMenu>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  /** Models each saved key can call. Null while the desktop app is still asking. */
  const [models, setModels] = useState<ModelGroup[] | null>(null);
  const [savingModel, setSavingModel] = useState(false);
  /** The Claude Code login and its models. Null until the desktop app has checked. */
  const [claude, setClaude] = useState<ClaudeLoginStatus | null>(null);
  // Empty means Claude Code's own default.
  const [claudeModel, setClaudeModel] = useState(() => readPref(CLAUDE_MODEL_PREF) ?? "");
  const [effort, setEffort] = useState(() => readPref(CLAUDE_EFFORT_PREF) ?? "");
  const textRef = useRef<HTMLTextAreaElement>(null);
  const projectChip = useRef<HTMLButtonElement>(null);
  const branchChip = useRef<HTMLButtonElement>(null);
  const modelChip = useRef<HTMLButtonElement>(null);

  // A new project: start from its default branch and, in the desktop app, read its other branches.
  useEffect(() => {
    setBranch(project?.defaultBranch ?? "main");
    setBranches([]);
    setCurrent(null);
    if (!desktop || !project?.folder) return;
    let live = true;
    desktop
      .inspectFolder(project.folder)
      .then((info) => {
        if (!live || !info) return;
        setBranches(info.branches);
        setCurrent(info.branch);
      })
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [project?.id, project?.folder, project?.defaultBranch]);

  // Keys and the Claude login can change in settings, which open over this screen: both are read again on closing.
  const inSettings = useLocation().path === "/account";

  // Model lists come from the keys on this computer. A pick is remembered there, so the next run calls it.
  useEffect(() => {
    if (inSettings) return;
    const bridge = desktop;
    if (!bridge || !project?.folder) {
      setModels(null);
      return;
    }
    let live = true;
    setModels(null);
    Promise.all(
      MODEL_PROVIDERS.map(async (provider): Promise<ModelGroup> => {
        try {
          const status = await bridge.keyStatus(provider.id);
          if (!status.source) return { ...provider, models: [], selected: null, active: false, error: null };
          const list = await bridge.models(provider.id);
          return { ...provider, models: list.models, selected: list.selected, active: list.active, error: null };
        } catch (err) {
          return { ...provider, models: [], selected: null, active: false, error: bridgeError(err) };
        }
      }),
    ).then((groups) => {
      if (live) setModels(groups);
    });
    return () => {
      live = false;
    };
  }, [project?.folder, inSettings]);

  // It starts Claude Code without a prompt, which takes a moment but costs nothing.
  useEffect(() => {
    if (!desktop || inSettings) return;
    let live = true;
    desktop
      .claudeLogin()
      .then((login) => live && setClaude(login))
      .catch(() => {});
    return () => {
      live = false;
    };
  }, [inSettings]);

  useLayoutEffect(() => {
    const el = textRef.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = `${Math.min(260, el.scrollHeight)}px`;
  }, [draft]);

  useEffect(() => {
    if (window.matchMedia("(pointer: fine)").matches) textRef.current?.focus();
  }, [project?.id]);

  const title = draft.trim();
  const canSend = Boolean(project) && title.length >= 3 && !busy;
  const branchList = Array.from(new Set([project?.defaultBranch ?? "main", ...branches]));
  // The worktree choice only matters for a real run on a folder on this computer.
  const local = Boolean(desktop && project?.folder);
  const inFolder = local && !worktree;
  const runBranch = inFolder ? (current ?? branch) : branch;

  const submit = async (e?: SyntheticEvent) => {
    e?.preventDefault();
    if (!canSend || !project) return;
    setBusy(true);
    setError(null);
    try {
      // Runs use the user's Claude Code login, billed by their plan, so there is no spend to pick. The default
      // limit only caps the API-key fallback.
      const run = await startRun(project.id, {
        title,
        branch: runBranch,
        budgetUsd: DEFAULT_RUN_BUDGET_USD,
        worktree: !inFolder,
        team: local && team,
      });
      setDraft("");
      navigate(`/p/${project.slug}/r/${run.id}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : "Couldn't start the run. Try again.");
    } finally {
      setBusy(false);
    }
  };

  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) void submit(e);
  };

  const close = () => setMenu(null);
  const toggle = (m: Exclude<OpenMenu, null>) => setMenu((cur) => (cur === m ? null : m));
  const chosen = models?.find((group) => group.active && group.selected);
  const chosenModel = chosen?.models.find((model) => model.id === chosen.selected);
  const claudeModels = claude?.signedIn ? claude.models : [];
  const claudeChoice = claudeModels.find((model) => model.id === claudeModel);
  // Levels the picked model takes; with Claude Code's default model, any level (it lowers one it can't use).
  const efforts: readonly string[] = claudeChoice ? claudeChoice.efforts : claudeModels.length ? EFFORTS : [];
  const modelLabel = chosenModel
    ? chosenModel.name !== chosenModel.id
      ? chosenModel.name
      : chosenModel.id
    : `${claudeChoice?.name ?? "Claude Code"}${effort && efforts.includes(effort) ? ` · ${effort}` : ""}`;
  const listed = models?.filter((group) => group.models.length > 0 || group.error) ?? [];

  const pickModel = async (provider: string, id: string) => {
    if (!desktop || savingModel) return;
    setSavingModel(true);
    setError(null);
    try {
      const list = await desktop.saveModel(provider, id);
      setModels(
        (cur) =>
          cur?.map((group) =>
            group.id === provider
              ? { ...group, models: list.models, selected: list.selected, active: true }
              : { ...group, active: false },
          ) ?? cur,
      );
      close();
    } catch (err) {
      setError(bridgeError(err));
    } finally {
      setSavingModel(false);
    }
  };

  const pickEffort = (level: string) => {
    setEffort(level);
    picked.effort = level;
    writePref(CLAUDE_EFFORT_PREF, level);
  };

  /** Runs go to Claude Code again, on `id` (empty for its default). */
  const pickClaude = async (id: string) => {
    if (chosen && !(await clearModel())) return;
    setClaudeModel(id);
    picked.model = id;
    writePref(CLAUDE_MODEL_PREF, id);
    const levels = claudeModels.find((model) => model.id === id)?.efforts;
    if (levels && !levels.includes(effort as Effort)) pickEffort("");
    close();
  };

  /** Resolves false when the pick couldn't be cleared; the error is shown. */
  const clearModel = async (): Promise<boolean> => {
    if (!desktop || savingModel) return false;
    setSavingModel(true);
    setError(null);
    try {
      await desktop.clearModel();
      setModels((cur) => cur?.map((group) => ({ ...group, active: false })) ?? cur);
      close();
      return true;
    } catch (err) {
      setError(bridgeError(err));
      return false;
    } finally {
      setSavingModel(false);
    }
  };

  return (
    <div className="flex flex-col gap-2.5">
      <form
        className="rounded-[18px] border border-border-strong bg-card shadow-[0_24px_50px_-36px_rgba(0,0,0,0.6)] transition-[border-color,box-shadow] duration-150 focus-within:border-[color-mix(in_oklab,var(--color-primary)_60%,var(--color-border-strong))] focus-within:shadow-[0_0_0_4px_color-mix(in_oklab,var(--color-primary)_12%,transparent),0_24px_50px_-36px_rgba(0,0,0,0.6)]"
        onSubmit={submit}
      >
        <label htmlFor="composer-input" className="sr-only">
          What should Orca build?
        </label>
        <textarea
          id="composer-input"
          ref={textRef}
          rows={3}
          value={draft}
          placeholder={project ? "Describe a feature, a fix or a refactor…" : "Choose a project, then describe what to build…"}
          onChange={(e) => setDraft(e.target.value)}
          onKeyDown={onKeyDown}
          className="block max-h-[260px] min-h-[84px] w-full resize-none bg-transparent px-[18px] pt-4 pb-1.5 text-[15.5px] leading-normal text-foreground placeholder:text-faint focus:outline-none"
        />
        <div className="flex flex-wrap items-center gap-1.5 px-2.5 pt-2 pb-2.5">
          <button
            ref={projectChip}
            className={cn(chip, !project && "border-dashed text-primary [&_svg]:text-primary")}
            type="button"
            aria-haspopup="dialog"
            aria-expanded={menu === "project"}
            onClick={() => toggle("project")}
          >
            {project ? <ProjectGlyph project={project} /> : <PlusIcon />}
            <span className={chipText}>{project ? project.name : "Choose project"}</span>
            {project && <CaretIcon />}
          </button>
          {project && (
            <button
              ref={branchChip}
              className={chip}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={menu === "branch"}
              aria-label={inFolder ? `Works on your folder's branch, ${runBranch}` : `Start from branch ${branch}`}
              title={inFolder ? "Without a worktree, the run works on the branch your folder is on." : undefined}
              disabled={inFolder}
              onClick={() => toggle("branch")}
            >
              <BranchIcon />
              <span className={cn(chipText, "font-mono text-xs")}>{runBranch}</span>
              {!inFolder && <CaretIcon />}
            </button>
          )}
          {local && (
            <button
              ref={modelChip}
              className={chip}
              type="button"
              aria-haspopup="dialog"
              aria-expanded={menu === "model"}
              aria-label={chosen ? `Model ${modelLabel}` : "Choose a model"}
              onClick={() => toggle("model")}
            >
              <ModelIcon />
              <span className={cn(chipText, "max-w-[160px]")}>{modelLabel}</span>
              <CaretIcon />
            </button>
          )}
          {local && (
            <ToggleChip
              label="Worktree"
              on={worktree}
              title={
                worktree
                  ? "On: the agent works in a separate worktree on its own orca/run-* branch, and your folder isn't touched."
                  : "Off: the agent works live in your folder on its current branch, and leaves the changes uncommitted for you."
              }
              onToggle={() => {
                setWorktree(!worktree);
                writePref("orca-worktree", worktree ? "off" : "on");
              }}
            />
          )}
          {local && (
            <ToggleChip
              label="Team"
              on={team}
              title={
                team
                  ? "On: a Planner plans the run, then a Builder, Tester and Reviewer work on it, and failed checks go back to the Builder."
                  : "Off: a single Builder agent does the whole task."
              }
              onToggle={() => {
                setTeam(!team);
                writePref("orca-team", team ? "off" : "on");
              }}
            />
          )}
          <button
            className="ml-auto grid size-[34px] flex-none place-items-center rounded-[10px] bg-primary p-0 text-primary-foreground disabled:bg-border-strong disabled:text-faint disabled:opacity-100 [&_svg]:size-4"
            type="submit"
            disabled={!canSend}
            aria-label="Start run"
          >
            {busy ? <Spinner /> : <ArrowUpIcon />}
          </button>
        </div>
      </form>
      {error && <Notice tone="error">{error}</Notice>}

      {menu === "project" && (
        <Popover anchor={projectChip} onClose={close} label="Choose a project">
          <ProjectMenu
            projects={projects}
            selectedId={project?.id}
            onClose={close}
            onChoose={(p) => {
              close();
              onSelectProject(p);
            }}
            onAdded={onSelectProject}
          />
        </Popover>
      )}
      {menu === "branch" && (
        <Popover anchor={branchChip} onClose={close} label="Start from branch">
          <Menu>
            <MenuHead>
              <span>Start from branch</span>
            </MenuHead>
            {branchList.map((b) => (
              <MenuItem
                key={b}
                icon={<BranchIcon />}
                name={b}
                mono
                checked={b === branch}
                onClick={() => {
                  setBranch(b);
                  close();
                }}
              />
            ))}
            <MenuNote quiet>The run starts from this branch.</MenuNote>
          </Menu>
        </Popover>
      )}
      {menu === "model" && (
        <Popover anchor={modelChip} onClose={close} label="Choose a model">
          <Menu>
            <MenuHead>
              <span>Model</span>
            </MenuHead>
            <MenuItem
              icon={<ModelIcon />}
              name="Claude Code"
              sub={
                claude?.signedIn
                  ? `Default model${claude.email ? ` · ${claude.email}` : ""}`
                  : "Your Claude login, when you're signed in"
              }
              checked={!chosen && !claudeChoice}
              disabled={savingModel}
              onClick={() => void pickClaude("")}
            />
            {claudeModels
              // The aliases (opus, sonnet...) cover the current models; older versions stay out of a short menu.
              .filter((model) => model.id !== "default" && !model.id.startsWith("claude-"))
              .map((model) => (
                <MenuItem
                  key={model.id}
                  icon={<ModelIcon />}
                  name={model.name}
                  sub={model.description || model.id}
                  checked={!chosen && claudeChoice?.id === model.id}
                  disabled={savingModel}
                  onClick={() => void pickClaude(model.id)}
                />
              ))}
            {!chosen && efforts.length > 0 && (
              <div
                className="flex flex-wrap items-center gap-1 px-2.5 pt-1 pb-2"
                role="radiogroup"
                aria-label="Effort"
                onKeyDown={(e) => {
                  const step = { ArrowRight: 1, ArrowDown: 1, ArrowLeft: -1, ArrowUp: -1 }[e.key];
                  if (!step) return;
                  e.preventDefault();
                  const levels = ["", ...efforts];
                  const at = Math.max(0, levels.indexOf(effort));
                  const next = levels[(at + step + levels.length) % levels.length]!;
                  pickEffort(next);
                  e.currentTarget.querySelector<HTMLElement>(`[data-level="${next}"]`)?.focus();
                }}
              >
                <span className="mr-1 font-mono text-[10.5px] tracking-[0.12em] text-faint uppercase">Effort</span>
                {["", ...efforts].map((level, i) => (
                  <button
                    key={level || "auto"}
                    type="button"
                    role="radio"
                    data-level={level}
                    aria-checked={effort === level}
                    // Roving focus: only the chosen level is in the Tab order (the first one when none is).
                    tabIndex={effort === level || (i === 0 && !efforts.includes(effort)) ? 0 : -1}
                    className={cn(
                      "h-6 rounded-[7px] border px-2 text-xs text-muted-foreground hover:border-border-strong",
                      effort === level && "border-primary bg-primary text-primary-foreground hover:border-primary",
                    )}
                    onClick={() => pickEffort(level)}
                  >
                    {level || "auto"}
                  </button>
                ))}
              </div>
            )}
            {models === null ? (
              <MenuNote>Loading models…</MenuNote>
            ) : listed.length === 0 ? (
              <MenuNote>
                <button
                  type="button"
                  className="text-primary"
                  onClick={() => {
                    close();
                    navigate("/account");
                  }}
                >
                  Add an API key
                </button>{" "}
                to call a model with your own account.
              </MenuNote>
            ) : (
              listed.map((group) => (
                <div key={group.id}>
                  <MenuSeparator />
                  <MenuHead>
                    <span>{group.label}</span>
                  </MenuHead>
                  {group.error ? (
                    <MenuNote>{group.error}</MenuNote>
                  ) : group.models.every((model) => !model.runnable) ? (
                    <MenuNote>This key's models can't be used for a run yet.</MenuNote>
                  ) : (
                    group.models
                      .filter((model) => model.runnable)
                      .map((model) => (
                        <MenuItem
                          key={model.id}
                          icon={<ModelIcon />}
                          name={model.id}
                          sub={model.name !== model.id ? model.name : undefined}
                          mono
                          checked={group.active && group.selected === model.id}
                          disabled={savingModel}
                          onClick={() => void pickModel(group.id, model.id)}
                        />
                      ))
                  )}
                </div>
              ))
            )}
            <MenuNote quiet>
              Claude Code runs on your Claude plan. A model under a key is called with that API key.
            </MenuNote>
          </Menu>
        </Popover>
      )}
    </div>
  );
}
