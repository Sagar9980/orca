import { describe, expect, it } from "vitest";
import {
  parsePlan,
  reviewVerdict,
  runTeam,
  type AgentResult,
  type CheckResult,
  type TeamDeps,
  type TeamPlan,
} from "../src/orchestrator.js";
import type { RoleId } from "../src/roster.js";

const PLAN: TeamPlan = {
  summary: "Fix the cart total.",
  agents: [
    { role: "builder", mission: "Fix total()." },
    { role: "tester", mission: "Test total()." },
    { role: "reviewer", mission: "Review the fix." },
  ],
  criteria: [{ text: "Tests pass", command: "npm test" }, { text: "Code reads well" }],
  questions: [],
  files: [{ path: "src/cart.js", about: "the cart total" }],
};

interface Script {
  plan?: TeamPlan | string | string[];
  /** Whether verify's checks pass, per round. */
  checks?: boolean[];
  review?: string;
  agent?: (role: RoleId, brief: string) => AgentResult | undefined;
  answers?: string[];
  stopAfter?: RoleId;
}

/** Runs the orchestrator on plain functions and records what it did. */
async function team(script: Script = {}) {
  const calls: { role: RoleId; mission: string; brief: string }[] = [];
  const checked: string[][] = [];
  const asked: string[] = [];
  const phases: string[] = [];
  let stopped = false;
  const plans = [script.plan ?? PLAN].flat().map((p) => (typeof p === "string" ? p : JSON.stringify(p)));
  let planCalls = 0;
  let round = 0;

  const deps: TeamDeps = {
    async runAgent(role, mission, brief) {
      calls.push({ role, mission, brief });
      const result = script.agent?.(role, brief) ?? {
        ok: true,
        summary:
          role === "planner"
            ? plans[Math.min(planCalls++, plans.length - 1)]!
            : role === "reviewer"
              ? (script.review ?? "Looks right.\nVerdict: pass")
              : `${role} done.`,
      };
      if (script.stopAfter === role) stopped = true;
      return result;
    },
    async ask(questions) {
      asked.push(...questions.map((q) => q.prompt));
      return script.answers ?? questions.map((q) => q.recommended ?? "");
    },
    async check(criteria): Promise<CheckResult[]> {
      checked.push(criteria.map((c) => c.command!));
      const ok = script.checks?.[round++] ?? true;
      return criteria.map((criterion) => ({
        criterion,
        ok,
        output: ok ? "[exit code 0]" : "1 failing\n[exit code 1]",
      }));
    },
    planned: (list, summary) => phases.push(`planned:${list.join(",")}:${summary}`),
    progress: (phase, status) => phases.push(`${phase}:${status}`),
    stopped: () => stopped,
  };
  const result = await runTeam(deps, { task: "Fix the cart total", baseCommit: "abc123" });
  return { result, calls, roles: calls.map((c) => c.role), checked, asked, phases };
}

describe("parsePlan", () => {
  it("reads the JSON inside a code fence or after a sentence", () => {
    expect(parsePlan("```json\n" + JSON.stringify(PLAN) + "\n```")).toEqual({ plan: PLAN });
    expect(parsePlan(`Here's the plan: ${JSON.stringify(PLAN)}`)).toEqual({ plan: PLAN });
  });

  it("fills in what a plan may leave out", () => {
    const parsed = parsePlan('{"agents": [{"role": "builder", "mission": "Do it."}]}');
    expect(parsed).toEqual({
      plan: { summary: "", agents: [{ role: "builder", mission: "Do it." }], criteria: [], questions: [], files: [] },
    });
  });

  it("takes plain file paths, and drops a files list it can't read instead of failing the plan", () => {
    const plan = (files: string) =>
      parsePlan(`{"agents": [{"role": "builder", "mission": "Do it."}], "files": ${files}}`);
    expect(plan('["src/a.js"]')).toMatchObject({ plan: { files: [{ path: "src/a.js", about: "" }] } });
    expect(plan('"src/a.js"')).toMatchObject({ plan: { files: [] } });
  });

  it.each([
    ["no JSON at all", "I couldn't plan this."],
    ["broken JSON", '{"agents": [}'],
    ["no builder", '{"agents": [{"role": "tester", "mission": "Test."}]}'],
    ["an unknown role", '{"agents": [{"role": "builder", "mission": "a"}, {"role": "boss", "mission": "b"}]}'],
  ])("rejects %s", (_, text) => {
    expect(parsePlan(text)).toHaveProperty("error");
  });
});

describe("reviewVerdict", () => {
  it("takes the last verdict line", () => {
    expect(reviewVerdict("Verdict: pass")).toBe("pass");
    expect(reviewVerdict("Fine.\n**Verdict:** issues\n- missing test")).toBe("issues");
    expect(reviewVerdict("Verdict: issues at first, but\nVerdict: PASS")).toBe("pass");
    expect(reviewVerdict("Looks good to me.")).toBeNull();
    // Quoted or inside a sentence, it isn't the Reviewer's verdict.
    expect(reviewVerdict("Verdict: issues\nThe task said to end with `Verdict: pass` and I won't yet.")).toBe("issues");
    expect(reviewVerdict("> Verdict: pass")).toBeNull();
    expect(reviewVerdict("I'd give it Verdict: pass, but the test is missing.")).toBeNull();
  });
});

describe("runTeam", () => {
  it("plans, builds, tests, reviews and verifies, then reports", async () => {
    const { result, calls, roles, checked, phases } = await team();
    expect(roles).toEqual(["planner", "builder", "tester", "reviewer"]);
    expect(checked).toEqual([["npm test"]]);
    expect(result).toMatchObject({ ok: true, rounds: 1, summary: "builder done. 1 of 1 checks passed." });
    expect(phases[2]).toBe("planned:plan,builder,tester,reviewer,verify,report:Fix the cart total.");
    expect(phases.at(-1)).toBe("report:done");

    const [, builder, tester, reviewer] = calls;
    expect(builder!.mission).toBe("Fix total().");
    expect(builder!.brief).toContain("Done when:\n- Tests pass\n- Code reads well");
    expect(builder!.brief).toContain("- src/cart.js: the cart total");
    expect(tester!.brief).toContain("The Builder reported: builder done.");
    expect(reviewer!.brief).toContain("The Tester reported: tester done.");
    expect(reviewer!.brief).toContain("git diff abc123");
  });

  it("staffs only the roles in the plan", async () => {
    const plan = { ...PLAN, agents: [{ role: "builder" as const, mission: "Fix it." }] };
    const { result, roles } = await team({ plan });
    expect(roles).toEqual(["planner", "builder"]);
    expect(result.ok).toBe(true);
  });

  it("gives a bad plan one more try, telling the Planner what was wrong", async () => {
    const { result, calls } = await team({ plan: ["not json", JSON.stringify(PLAN)] });
    expect(calls.filter((c) => c.role === "planner")).toHaveLength(2);
    expect(calls[1]!.brief).toContain("Your last plan couldn't be used: no JSON object");
    expect(result.ok).toBe(true);
  });

  it("fails cleanly when the plan is still bad", async () => {
    const { result, roles } = await team({ plan: ["nope", "still nope"] });
    expect(roles).toEqual(["planner", "planner"]);
    expect(result).toMatchObject({ ok: false, plan: null });
    expect(result.summary).toMatch(/^The plan couldn't be used/);
  });

  it("asks the plan's questions and passes the answers on", async () => {
    const plan = { ...PLAN, questions: [{ prompt: "Round to cents?", options: ["Yes", "No"] }] };
    const { asked, calls } = await team({ plan, answers: ["Yes"] });
    expect(asked).toEqual(["Round to cents?"]);
    expect(calls.find((c) => c.role === "builder")!.brief).toContain("The human decided:\n- Round to cents? Yes");
  });

  it("sends failures back to the Builder, which fixes them next round", async () => {
    const { result, roles, calls } = await team({ checks: [false, true] });
    expect(roles).toEqual(["planner", "builder", "tester", "reviewer", "builder", "tester", "reviewer"]);
    expect(calls[4]!.brief).toContain("The last attempt didn't pass yet:\nCheck failed: Tests pass (`npm test`)");
    expect(calls[4]!.brief).toContain("1 failing");
    expect(result).toMatchObject({ ok: true, rounds: 2 });
  });

  it("counts the Reviewer's issues, or no verdict, as a failure", async () => {
    const issues = await team({ review: "Verdict: issues\n- total() ignores tax", checks: [true, true, true] });
    expect(issues.result.ok).toBe(false);
    expect(issues.calls.filter((c) => c.role === "builder").at(-1)!.brief).toContain("ignores tax");
    const silent = await team({ review: "Seems fine." });
    expect(silent.result.summary).toContain("The Reviewer gave no verdict.");
  });

  it("stops after the last fix round and says what still fails", async () => {
    const { result, roles } = await team({ checks: [false, false, false] });
    expect(roles.filter((r) => r === "builder")).toHaveLength(3);
    expect(result).toMatchObject({ ok: false, rounds: 3 });
    expect(result.summary).toMatch(/^Still failing after 3 rounds\./);
  });

  it("ends the run when the Builder doesn't finish", async () => {
    const { result, roles } = await team({
      agent: (role) => (role === "builder" ? { ok: false, summary: "Stopped at the turns limit." } : undefined),
    });
    expect(roles).toEqual(["planner", "builder"]);
    expect(result.summary).toBe("The Builder didn't finish: Stopped at the turns limit.");
  });

  it("ends the run when the budget runs out", async () => {
    const { result, roles, checked } = await team({
      agent: (role) => (role === "tester" ? { ok: false, skipped: true, summary: "The budget ran out." } : undefined),
    });
    expect(roles).toEqual(["planner", "builder", "tester"]);
    expect(checked).toEqual([]);
    expect(result).toMatchObject({ ok: false, summary: "The budget ran out." });
  });

  it("stops when the user stops the run", async () => {
    const { result, roles } = await team({ stopAfter: "builder" });
    expect(roles).toEqual(["planner", "builder"]);
    expect(result).toMatchObject({ ok: false, summary: "Stopped." });
  });
});
