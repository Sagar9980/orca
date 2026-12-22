import { AsyncLocalStorageProviderSingleton } from "@langchain/core/singletons";
import { Annotation, END, START, StateGraph } from "@langchain/langgraph";
import { z } from "zod";
import type { RoleId } from "./roster.js";

// The outer loop of a team run (contexts/orchestrator.md): a Planner writes the plan, then Builder -> Tester ->
// Reviewer -> verify, and failures go back to the Builder up to `maxFixRounds` times. Agents run one after another in
// the run's one worktree. The graph only decides what runs next; running agents, asking the human and running checks
// are `TeamDeps` from run.ts, so this file has no events or I/O of its own and tests can drive it with plain functions.

/** How one agent's work ended. */
export interface AgentResult {
  ok: boolean;
  /** The agent's last reply when it finished, else why it stopped. */
  summary: string;
  /** The agent never started because the run's budget ran out. */
  skipped?: boolean;
}

const Question = z.object({
  prompt: z.string().min(1),
  options: z.array(z.string()).optional(),
  recommended: z.string().optional(),
});

const PlanSchema = z.object({
  summary: z.string().default(""),
  agents: z
    .array(z.object({ role: z.enum(["builder", "tester", "reviewer"]), mission: z.string().min(1) }))
    .refine((agents) => agents.some((a) => a.role === "builder"), "the plan needs a builder"),
  criteria: z.array(z.object({ text: z.string().min(1), command: z.string().min(1).optional() })).default([]),
  questions: z.array(Question).default([]),
  /** The files the Planner found that matter, so the other agents start there instead of exploring again. */
  // Only a hint: plain path strings are taken too, and a list that still doesn't fit is dropped rather than failing
  // the plan, which would cost a second Planner run.
  files: z
    .array(
      z.preprocess(
        (f) => (typeof f === "string" ? { path: f } : f),
        z.object({ path: z.string().min(1), about: z.string().default("") }),
      ),
    )
    .default([])
    .catch([]),
});

export type TeamPlan = z.infer<typeof PlanSchema>;
export type PlanQuestion = z.infer<typeof Question>;
export type Criterion = TeamPlan["criteria"][number];
/** The roles a plan can staff; the Planner itself always runs first. */
export type TeamRole = TeamPlan["agents"][number]["role"];

/** Reads the Planner's reply: a JSON object, maybe inside a code fence or after a sentence. */
export function parsePlan(text: string): { plan: TeamPlan } | { error: string } {
  const start = text.indexOf("{");
  const end = text.lastIndexOf("}");
  if (start < 0 || end < start) return { error: "no JSON object in the reply" };
  let json: unknown;
  try {
    json = JSON.parse(text.slice(start, end + 1));
  } catch (err) {
    return { error: `the JSON doesn't parse (${err instanceof Error ? err.message : String(err)})` };
  }
  const parsed = PlanSchema.safeParse(json);
  if (!parsed.success) return { error: parsed.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ") };
  return { plan: parsed.data };
}

/** The Reviewer's last `Verdict:` line, or null when it gave none. Only a line of its own counts, bold or not. */
export function reviewVerdict(text: string): "pass" | "issues" | null {
  const all = [...text.matchAll(/^[ \t*_`]*verdict[*_`]*[ \t]*:[ \t*_`]*(pass|issues)[ \t*_`.]*$/gim)];
  return all.length ? (all[all.length - 1]![1]!.toLowerCase() as "pass" | "issues") : null;
}

export interface CheckResult {
  criterion: Criterion;
  ok: boolean;
  /** The command's output, or why it didn't run. */
  output: string;
}

/** The phases a team run shows as its plan steps. */
export type Phase = "plan" | TeamRole | "verify" | "report";

export interface TeamDeps {
  /** Runs one agent on its brief until it finishes. `mission` goes on its card, which is spawned the first time. */
  runAgent(role: RoleId, mission: string, brief: string): Promise<AgentResult>;
  /** Asks the human the plan's questions; resolves with one answer per question. */
  ask(questions: PlanQuestion[]): Promise<string[]>;
  /** Runs the criteria that have a command, in the worktree. */
  check(criteria: Criterion[]): Promise<CheckResult[]>;
  /** The plan is known: which phases this run will go through, and the plan in one sentence. */
  planned(phases: Phase[], summary: string): void;
  /** A phase started or finished. */
  progress(phase: Phase, status: "active" | "done"): void;
  /** True once the user stopped the run. */
  stopped(): boolean;
}

export interface TeamOptions {
  /** The user's task, with any notes about the workspace. */
  task: string;
  /** The commit the run started from, so the Reviewer can diff all of the work. */
  baseCommit: string;
  /** Rounds after the first where failures go back to the Builder. */
  maxFixRounds?: number;
}

/** How a team run ended. */
export interface TeamResult {
  ok: boolean;
  summary: string;
  plan: TeamPlan | null;
  rounds: number;
}

interface Report {
  role: RoleId;
  round: number;
  result: AgentResult;
}

const TeamState = Annotation.Root({
  plan: Annotation<TeamPlan | null>({ reducer: (_, b) => b, default: () => null }),
  answers: Annotation<{ question: string; answer: string }[]>({ reducer: (_, b) => b, default: () => [] }),
  round: Annotation<number>({ reducer: (_, b) => b, default: () => 0 }),
  reports: Annotation<Report[]>({ reducer: (a, b) => a.concat(b), default: () => [] }),
  checks: Annotation<CheckResult[]>({ reducer: (_, b) => b, default: () => [] }),
  /** What the last round left failing, for the Builder's next brief. */
  failures: Annotation<string>({ reducer: (_, b) => b, default: () => "" }),
  /** Set when the run should go straight to the report: done, failed, stopped or out of budget. */
  outcome: Annotation<{ ok: boolean; summary: string } | null>({ reducer: (_, b) => b, default: () => null }),
});

type State = typeof TeamState.State;

/** How much of a failing output goes back to the Builder. */
const MAX_FAILURE_CHARS = 2000;

export async function runTeam(deps: TeamDeps, options: TeamOptions): Promise<TeamResult> {
  const { task, baseCommit, maxFixRounds = 2 } = options;

  /**
   * Each agent runs its own worker graph. LangGraph finds the graph a call runs in through async context, so a worker
   * started inside a node here would count as a subgraph, and its pause between turns would throw `GraphInterrupt`
   * up through this graph. Running agents outside that context keeps the two graphs apart.
   */
  const runAgent: TeamDeps["runAgent"] = (role, mission, brief) =>
    AsyncLocalStorageProviderSingleton.getInstance().run(undefined, () => deps.runAgent(role, mission, brief));

  const latest = (state: State, role: RoleId) => [...state.reports].reverse().find((r) => r.role === role)?.result;
  const mission = (state: State, role: TeamRole) => state.plan!.agents.find((a) => a.role === role)?.mission;
  const staffed = (state: State, role: TeamRole) => mission(state, role) !== undefined;

  /** What an agent is told: the task, its part, the criteria, the human's answers and what the others reported. */
  function brief(state: State, role: TeamRole): string {
    const plan = state.plan!;
    const parts = [`Task: ${task}`, `Your part: ${mission(state, role)}`];
    if (plan.criteria.length) parts.push(`Done when:\n${plan.criteria.map((c) => `- ${c.text}`).join("\n")}`);
    if (plan.files.length)
      parts.push(
        `The Planner already looked around. Start from these files instead of exploring the project again:\n` +
          plan.files.map((f) => `- ${f.path}${f.about ? `: ${f.about}` : ""}`).join("\n"),
      );
    if (state.answers.length)
      parts.push(`The human decided:\n${state.answers.map((a) => `- ${a.question} ${a.answer}`).join("\n")}`);
    if (role === "builder" && state.failures) parts.push(`The last attempt didn't pass yet:\n${state.failures}`);
    if (role !== "builder") parts.push(`The Builder reported: ${latest(state, "builder")?.summary || "(nothing)"}`);
    if (role === "reviewer") {
      const tester = latest(state, "tester");
      if (tester) parts.push(`The Tester reported: ${tester.summary}`);
      parts.push(`The work started at commit ${baseCommit}; \`git diff ${baseCommit}\` shows all of it.`);
    }
    return parts.join("\n\n");
  }

  /** Runs one agent and records its report; a stop, an empty budget or a failed Builder ends the run. */
  async function agentNode(state: State, role: TeamRole): Promise<Partial<State>> {
    deps.progress(role, "active");
    const result = await runAgent(role, mission(state, role)!, brief(state, role));
    deps.progress(role, "done");
    const report = { role, round: state.round, result };
    if (deps.stopped()) return { reports: [report], outcome: { ok: false, summary: "Stopped." } };
    if (result.skipped) return { reports: [report], outcome: { ok: false, summary: result.summary } };
    if (role === "builder" && !result.ok)
      return { reports: [report], outcome: { ok: false, summary: `The Builder didn't finish: ${result.summary}` } };
    return { reports: [report] };
  }

  async function plan(): Promise<Partial<State>> {
    deps.progress("plan", "active");
    let reply = await runAgent("planner", "Plan the work", `Plan this task for the team:\n\n${task}`);
    let parsed = reply.ok ? parsePlan(reply.summary) : null;
    // One more try on a bad plan; the Planner starts fresh, so it is told what was wrong.
    if (parsed && "error" in parsed && !deps.stopped()) {
      reply = await runAgent(
        "planner",
        "Plan the work",
        `Plan this task for the team:\n\n${task}\n\nYour last plan couldn't be used: ${parsed.error}. ` +
          `Reply with only the JSON object.`,
      );
      parsed = reply.ok ? parsePlan(reply.summary) : null;
    }
    deps.progress("plan", "done");
    const report: Report = { role: "planner", round: 0, result: reply };
    if (deps.stopped()) return { reports: [report], outcome: { ok: false, summary: "Stopped." } };
    if (reply.skipped) return { reports: [report], outcome: { ok: false, summary: reply.summary } };
    if (!parsed) return { reports: [report], outcome: { ok: false, summary: `Planning failed: ${reply.summary}` } };
    if ("error" in parsed)
      return { reports: [report], outcome: { ok: false, summary: `The plan couldn't be used: ${parsed.error}` } };
    const roles = (["builder", "tester", "reviewer"] as const).filter((r) =>
      parsed.plan.agents.some((a) => a.role === r),
    );
    deps.planned(["plan", ...roles, "verify", "report"], parsed.plan.summary);
    return { reports: [report], plan: parsed.plan };
  }

  async function ask(state: State): Promise<Partial<State>> {
    const questions = state.plan!.questions;
    if (!questions.length) return {};
    const answers = await deps.ask(questions);
    if (deps.stopped()) return { outcome: { ok: false, summary: "Stopped." } };
    return { answers: questions.map((q, i) => ({ question: q.prompt, answer: answers[i] ?? "" })) };
  }

  async function verify(state: State): Promise<Partial<State>> {
    deps.progress("verify", "active");
    const checks = await deps.check(state.plan!.criteria.filter((c) => c.command));
    deps.progress("verify", "done");
    if (deps.stopped()) return { checks, outcome: { ok: false, summary: "Stopped." } };

    const problems: string[] = [];
    for (const c of checks.filter((c) => !c.ok))
      problems.push(`Check failed: ${c.criterion.text} (\`${c.criterion.command}\`)\n${tail(c.output)}`);
    if (staffed(state, "tester")) {
      const tester = latest(state, "tester");
      if (tester && !tester.ok) problems.push(`The Tester didn't finish: ${tester.summary}`);
    }
    if (staffed(state, "reviewer")) {
      const review = latest(state, "reviewer")!;
      const verdict = reviewVerdict(review.summary);
      if (verdict !== "pass")
        problems.push(
          verdict === "issues" ? `The Reviewer found issues:\n${review.summary}` : `The Reviewer gave no verdict.`,
        );
    }
    if (!problems.length) return { checks, failures: "" };
    const failures = problems.join("\n\n");
    if (state.round >= maxFixRounds)
      return {
        checks,
        failures,
        outcome: { ok: false, summary: `Still failing after ${state.round + 1} rounds.\n\n${failures}` },
      };
    return { checks, failures, round: state.round + 1 };
  }

  function report(state: State): Partial<State> {
    deps.progress("report", "done");
    if (state.outcome) return {};
    const passed = state.checks.length ? ` ${state.checks.length} of ${state.checks.length} checks passed.` : "";
    return { outcome: { ok: true, summary: `${latest(state, "builder")?.summary ?? ""}${passed}`.trim() } };
  }

  /** The next node, unless the run already has its outcome. */
  const then = (next: string) => (state: State) => (state.outcome ? "report" : next);
  const afterBuild = (state: State) =>
    state.outcome ? "report" : staffed(state, "tester") ? "tester" : staffed(state, "reviewer") ? "reviewer" : "verify";
  const afterTest = (state: State) => (state.outcome ? "report" : staffed(state, "reviewer") ? "reviewer" : "verify");
  const afterVerify = (state: State) => (state.outcome || !state.failures ? "report" : "builder");

  const graph = new StateGraph(TeamState)
    .addNode("planner", plan)
    .addNode("ask", ask)
    .addNode("builder", (s: State) => agentNode(s, "builder"))
    .addNode("tester", (s: State) => agentNode(s, "tester"))
    .addNode("reviewer", (s: State) => agentNode(s, "reviewer"))
    .addNode("verify", verify)
    .addNode("report", report)
    .addEdge(START, "planner")
    .addConditionalEdges("planner", then("ask"), ["ask", "report"])
    .addConditionalEdges("ask", then("builder"), ["builder", "report"])
    .addConditionalEdges("builder", afterBuild, ["tester", "reviewer", "verify", "report"])
    .addConditionalEdges("tester", afterTest, ["reviewer", "verify", "report"])
    .addConditionalEdges("reviewer", then("verify"), ["verify", "report"])
    .addConditionalEdges("verify", afterVerify, ["builder", "report"])
    .addEdge("report", END)
    .compile();

  // Each round passes at most six nodes; the limit only guards against a routing bug looping forever.
  const final = await graph.invoke({}, { recursionLimit: 10 + (maxFixRounds + 1) * 6 });
  return { ...final.outcome!, plan: final.plan, rounds: final.round + 1 };
}

/** The end of a long output, where test runners put the failures. */
function tail(text: string): string {
  return text.length > MAX_FAILURE_CHARS ? `...${text.slice(-MAX_FAILURE_CHARS)}` : text;
}
