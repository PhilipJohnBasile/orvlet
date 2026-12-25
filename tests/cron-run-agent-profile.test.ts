// Run with: pnpm exec tsx --test tests/cron-run-agent-profile.test.ts
// specs/dots.md "Proactive research": a run of an automation with an agent profile creates its task
// with that profile, read from the stored automation; a bound task cannot take a profile; a missing
// stored automation fails the run instead of running it without its profile.
import assert from "node:assert/strict";
import test from "node:test";
import type { TraceId } from "@orvlet/shared";
import {
  checkDotResearchFollowUpTarget,
  checkDotResearchRunnable,
  DotResearchDeferredError,
  openCronRunTask,
  readCronRunAgentProfile,
  readCronRunStoredBinding,
} from "../packages/desktop/src/host/cronRunTask.ts";

function recordingTaskService() {
  const calls: Array<{ method: string; params: Record<string, unknown> }> = [];
  const record =
    (method: string, result?: unknown) =>
    async (params: Record<string, unknown>) => {
      calls.push({ method, params });
      return result as never;
    };
  return {
    calls,
    service: {
      createTask: record("createTask", { taskId: "task-new" }),
      resumeTask: record("resumeTask"),
      setAutomationSessionConfig: record("setAutomationSessionConfig"),
      setConfigOption: record("setConfigOption"),
      sendPrompt: record("sendPrompt"),
    },
  };
}

const base = {
  automationId: "automation-1",
  workspacePath: "/Users/me/.orvlet/workspace/default",
  traceId: "automation-1:manual:1" as TraceId,
  modelSelection: { providerId: "local", modelId: "fake" } as never,
  mode: "build" as const,
};

test("a run with a profile creates its task with that profile", async () => {
  const { calls, service } = recordingTaskService();
  const result = await openCronRunTask({ ...base, orvletTaskService: service as never, agentProfile: "dot-research" });
  assert.deepEqual(result, { taskId: "task-new", existing: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.method, "createTask");
  assert.equal(calls[0]?.params.agentProfile, "dot-research");
  assert.equal(calls[0]?.params.mode, "build");
});

test("a run without a profile creates its task without one", async () => {
  const { calls, service } = recordingTaskService();
  await openCronRunTask({ ...base, orvletTaskService: service as never });
  assert.equal("agentProfile" in (calls[0]?.params ?? {}), false);
});

test("a profile never runs in an existing task", async () => {
  const { calls, service } = recordingTaskService();
  await assert.rejects(
    openCronRunTask({ ...base, orvletTaskService: service as never, agentProfile: "dot-research", targetTaskId: "task-old" }),
    /cannot run in an existing task/,
  );
  assert.equal(calls.length, 0);
});

test("the profile is read from the stored automation; a missing automation fails the run", async () => {
  const stored = new Map([["automation-1", { agentProfile: "dot-research" }], ["automation-2", {}]]);
  const repo = { get: async (id: string) => stored.get(id) ?? null };
  assert.equal(await readCronRunAgentProfile(repo, "automation-1", "/w"), "dot-research");
  assert.equal(await readCronRunAgentProfile(repo, "automation-2", "/w"), undefined);
  await assert.rejects(readCronRunAgentProfile(repo, "automation-3", "/w"), /no longer exists/);
});

test("a stale dot-research run turns its automation off instead of being retried", async () => {
  const on = {
    version: 1 as const, enabled: true, name: "Juniper", about: "", goals: [], preferences: [], paused: false,
    research: { enabled: true, intervalHours: 24, allowWeb: false }, createdAt: 1, updatedAt: 1,
  };
  for (const [loaded, reason] of [
    [{ ok: true, settings: null }, /not set up/],
    [{ ok: false, error: "bad" }, /could not be read/],
    [{ ok: true, settings: { ...on, research: { ...on.research, enabled: false } } }, /research is turned off/],
    [{ ok: true, settings: { ...on, paused: true } }, /paused/],
  ] as const) {
    let disabled = 0;
    await assert.rejects(
      checkDotResearchRunnable({ agentProfile: "dot-research", loadDot: async () => loaded as never, disableAutomation: async () => void disabled++ }),
      (error: Error) => reason.test(error.message) && /The research automation was turned off\./.test(error.message),
    );
    assert.equal(disabled, 1);
  }
  let disabled = 0;
  await checkDotResearchRunnable({ agentProfile: "dot-research", loadDot: async () => ({ ok: true, settings: on }), disableAutomation: async () => void disabled++ });
  // Other automations are not looked at.
  await checkDotResearchRunnable({ agentProfile: undefined, loadDot: async () => { throw new Error("not read"); }, disableAutomation: async () => void disabled++ });
  assert.equal(disabled, 0);
});

test("scheduled research waits while the user is working and runs once they are away", async () => {
  const settings = {
    version: 1 as const, enabled: true, name: "Juniper", about: "", goals: [], preferences: [], paused: false,
    research: { enabled: true, intervalHours: 24, allowWeb: false }, createdAt: 1, updatedAt: 1,
  };
  const check = (userActivity: { idleSeconds: number; runningTaskCount: number } | undefined, research = settings.research) =>
    checkDotResearchRunnable({
      agentProfile: "dot-research",
      loadDot: async () => ({ ok: true, settings: { ...settings, research } }),
      disableAutomation: async () => assert.fail("a waiting run never turns research off"),
      ...(userActivity ? { userActivity } : {}),
      now: 1_000,
    });
  // A task is running: wait, whatever the input idle time.
  await assert.rejects(check({ idleSeconds: 3_600, runningTaskCount: 1 }), (error: unknown) =>
    error instanceof DotResearchDeferredError && error.retryAt === 1_000 + 5 * 60_000 && /a task is running/.test(error.message));
  // Input in the last five minutes (the default): wait.
  await assert.rejects(check({ idleSeconds: 299, runningTaskCount: 0 }), /away for 5 minutes/);
  // Away five minutes and nothing running: run.
  await check({ idleSeconds: 300, runningTaskCount: 0 });
  // The user's own threshold, and 0 waits for running tasks only.
  await assert.rejects(check({ idleSeconds: 600, runningTaskCount: 0 }, { ...settings.research, idleMinutes: 15 }), /away for 15 minutes/);
  await check({ idleSeconds: 0, runningTaskCount: 0 }, { ...settings.research, idleMinutes: 0 });
  // Run now carries no activity and never waits.
  await check(undefined);
  // Other automations never wait.
  await checkDotResearchRunnable({
    agentProfile: undefined, loadDot: async () => assert.fail("not read"), disableAutomation: async () => {},
    userActivity: { idleSeconds: 0, runningTaskCount: 3 },
  });
});

// specs/dots.md, "Follow-ups in a research chat".
test("a verified research follow-up resumes its research task and never creates one or passes a profile", async () => {
  const { calls, service } = recordingTaskService();
  const result = await openCronRunTask({
    ...base,
    orvletTaskService: service as never,
    agentProfile: "dot-research",
    targetTaskId: "task-research",
    researchFollowUpVerified: true,
  });
  assert.deepEqual(result, { taskId: "task-research", existing: true });
  assert.deepEqual(calls.map((call) => call.method), ["resumeTask", "setAutomationSessionConfig"]);
  assert.equal("agentProfile" in (calls[0]?.params ?? {}), false, "the task keeps its stored read-only snapshot");
  // The flag never lets another profile into an existing task.
  await assert.rejects(
    openCronRunTask({ ...base, orvletTaskService: service as never, agentProfile: "dot", targetTaskId: "task-x", researchFollowUpVerified: true }),
    /cannot run in an existing task/,
  );
});

test("a follow-up target must match the stored binding and be one of the bot's research tasks", async () => {
  const isResearchRunTask = async (taskId: string) => taskId === "task-research";
  const check = (overrides: Partial<Parameters<typeof checkDotResearchFollowUpTarget>[0]>) =>
    checkDotResearchFollowUpTarget({
      agentProfile: "dot-research",
      storedTargetTaskId: "task-research",
      requestTargetTaskId: "task-research",
      isResearchRunTask,
      ...overrides,
    });
  assert.equal(await check({}), true);
  assert.equal(await check({ storedTargetTaskId: undefined, requestTargetTaskId: undefined }), false, "the research schedule itself");
  assert.equal(await check({ agentProfile: undefined }), false, "not a research automation");
  await assert.rejects(check({ requestTargetTaskId: "task-other" }), /does not match the stored automation/);
  await assert.rejects(check({ storedTargetTaskId: undefined }), /does not match the stored automation/);
  await assert.rejects(
    check({ storedTargetTaskId: "task-project", requestTargetTaskId: "task-project" }),
    /can only run in one of your bot's research chats/,
  );
  const repo = { get: async () => ({ agentProfile: "dot-research", targetTaskId: "task-research" }) };
  assert.deepEqual(await readCronRunStoredBinding(repo, "a", "/w"), {
    contextMode: undefined,
    contextRevision: undefined,
    agentProfile: "dot-research",
    targetTaskId: "task-research",
  });
});
