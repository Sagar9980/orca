import { openHumanRequests, replay, type ClientCommand, type RunEvent } from "@orca/shared";
import { beforeAll, describe, expect, it } from "vitest";
import { fakeClient } from "../src/fakeClient.js";
import { startRun, type RunHandle, type StartRunOptions } from "../src/run.js";
import { git, testRepo } from "./helpers.js";

let repo: string;
beforeAll(async () => {
  repo = await testRepo();
});

/** Starts a run on the fake model; `react` sees every event and may send commands back. */
async function fakeRun(
  runId: string,
  react: (e: RunEvent, send: (c: ClientCommand) => void) => void,
  branch?: string,
  extra: Partial<StartRunOptions> = {},
) {
  const events: RunEvent[] = [];
  let handle: RunHandle | undefined;
  const send = (c: ClientCommand) => setTimeout(() => handle!.send(c), 5);
  handle = startRun({
    runId,
    title: "Try the desktop flow",
    project: repo,
    branch,
    maxUsd: 1,
    client: fakeClient({ delayMs: 5 }),
    ...extra,
    onEvent(e) {
      events.push(e);
      react(e, send);
    },
  });
  await handle.done;
  return { events, state: replay(events)!, handle };
}

const answerAll =
  (response: string) =>
  (e: RunEvent, send: (c: ClientCommand) => void): void => {
    if (e.type === "human.requested")
      send({ type: "human.respond", runId: e.runId, requestId: e.request.id, response });
  };

describe("startRun", () => {
  it("reports a run as RunEvents the UI reducer can rebuild", async () => {
    const { events, state, handle } = await fakeRun("r1", answerAll("Approved"));

    expect(events.map((e) => e.seq)).toEqual(events.map((_, i) => i + 1));
    expect(state.run.status).toBe("done");
    expect(state.run.workBranch).toBe("orca/run-r1");
    expect(Object.keys(state.agents)).toEqual(["builder"]);
    expect(Object.keys(state.subAgents)).toEqual(["builder.worker"]);
    expect(Object.values(state.humanRequests).map((r) => r.type)).toEqual(["approval"]);
    expect(openHumanRequests(state)).toHaveLength(0);
    expect(state.run.budget.spentUsd).toBeGreaterThan(0);
    expect(handle.events()).toEqual(events);
    expect(git(repo, "show", "orca/run-r1:ORCA_DEMO.md")).toContain("fake model");
  });

  it("pauses between turns and resumes", async () => {
    let paused = false;
    const { events, state } = await fakeRun("r2", (e, send) => {
      if (e.type === "human.requested" && !paused) {
        paused = true;
        send({ type: "run.pause", runId: e.runId });
        setTimeout(() => send({ type: "run.resume", runId: e.runId }), 30);
      }
      answerAll("Approved")(e, send);
    });
    const statuses = events.flatMap((e) => (e.type === "run.updated" && e.patch.status ? [e.patch.status] : []));
    expect(statuses).toContain("paused");
    expect(state.run.status).toBe("done");
  });

  it("declined calls don't run", async () => {
    const { state } = await fakeRun("r3", answerAll("Declined"));
    const issues = Object.values(state.messages)
      .filter((m) => m.kind === "issue")
      .map((m) => m.text);
    expect(issues).toContainEqual(expect.stringMatching(/^Not run: Running git stash list\. Denied by the human/));
    // Creating a file needs no yes any more, so the run still has that change on its branch.
    expect(git(repo, "show", "--name-only", "--format=", "orca/run-r3")).toBe("ORCA_DEMO.md");
  });

  it("stop ends a run that is waiting on the human", async () => {
    let handleStop: (() => void) | undefined;
    const events: RunEvent[] = [];
    const handle = startRun({
      runId: "r4",
      title: "stop",
      project: repo,
      maxUsd: 1,
      client: fakeClient({ delayMs: 5 }),
      onEvent(e) {
        events.push(e);
        if (e.type === "human.requested") handleStop?.();
      },
    });
    handleStop = () => handle.stop();
    await handle.done;
    const state = replay(events)!;
    expect(state.run.status).toBe("failed");
    expect(state.run.summary).toMatch(/^Stopped/);
  });

  it("fails cleanly when the branch doesn't exist", async () => {
    const { state } = await fakeRun("r5", () => {}, "no-such-branch");
    expect(state.run.status).toBe("failed");
    expect(state.run.summary).toMatch(/doesn't exist/);
  });

  it("runs a team: plans, asks, builds, tests, reviews and verifies", async () => {
    const { state, events } = await fakeRun(
      "t1",
      (e, send) => {
        if (e.type !== "human.requested") return;
        const response = e.request.type === "decision" ? "Spanish" : "Approved";
        send({ type: "human.respond", runId: e.runId, requestId: e.request.id, response });
      },
      undefined,
      { team: true },
    );

    expect(state.run.summary).toContain("1 of 1 checks passed.");
    expect(state.run.status).toBe("done");
    expect(Object.keys(state.agents)).toEqual(["planner", "builder", "tester", "reviewer"]);
    expect(Object.values(state.agents).map((a) => a.status)).toEqual(["done", "done", "done", "done"]);
    expect(state.agents.builder!.mission).toBe("Add ORCA_DEMO.md with a one-line note.");
    expect(state.agents.planner!.summary).toBe("Add a short note to the project.");
    expect(state.subAgents["planner.worker"]!.activity).not.toBe("Working on it again");
    expect(state.run.plan.map((s) => `${s.id}:${s.status}`)).toEqual([
      "plan:done",
      "builder:done",
      "tester:done",
      "reviewer:done",
      "verify:done",
      "report:done",
    ]);

    const requests = Object.values(state.humanRequests);
    expect(requests.map((r) => [r.type, r.agentId])).toEqual([
      ["decision", "planner"],
      ["approval", "builder"],
    ]);
    expect(requests[0]!.options).toEqual(["English", "Spanish"]);
    // The answer reaches the Builder, and the check ran for real in the worktree.
    const builderPrompt = state.messages.find((m) => m.agentId === "builder" && m.kind === "prompt")!;
    expect(builderPrompt.text).toContain("Which language should the note be in? Spanish");
    expect(state.messages.map((m) => m.text)).toContain("Passed: ORCA_DEMO.md exists (`test -f ORCA_DEMO.md`)");
    expect(state.run.summary).toContain("1 of 1 checks passed.");
    expect(events.filter((e) => e.type === "run.finished")).toHaveLength(1);
    expect(git(repo, "show", "orca/run-t1:ORCA_DEMO.md")).toContain("fake model");
  });

  it("stops a team run cleanly when the budget can't cover an agent", async () => {
    const { state } = await fakeRun("t2", answerAll("Approved"), undefined, { team: true, maxUsd: 0.01 });
    expect(state.run.status).toBe("failed");
    expect(state.run.summary).toMatch(/^The budget ran out before the Planner could start/);
    // The Planner's card was up before the budget check, so it ends too.
    expect(state.agents.planner?.status).toBe("issue");
    expect(state.subAgents["planner.worker"]?.state).toBe("issue");
    expect(state.run.workBranch).toBeNull();
  });
});
