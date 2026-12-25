// Run with: pnpm exec tsx --test tests/agent-data-self-scheduled-run.test.ts
// (loads the built @orvlet/core: build it first after changes to the CLI packages).
//
// A custom agent schedules its own next run and that run reads its private database
// (specs/agent-data.md "A self-scheduled run reads the agent's data"; specs/scheduled-tasks.md).
// Real parts: the Orvlet protocol agent (two separate OS processes on one isolated home, the second
// started after the first exited), its AgentData SQLite store and CronCreate tool, the Host's
// automation request handler and AutomationService over a temporary tasks-index.sqlite, the
// scheduler utility process code (packages/desktop/src/scheduler/index.ts, run in a VM with a
// controlled clock, as tests/desktop-scheduler-runtime.test.ts does), the Host's run delivery
// (deliverCronRunPrompt) and run outcome recording, and the services' v4 command helpers.
// Replaced: the model (a scripted OpenAI-compatible server on 127.0.0.1 decides each step), Main's
// message forwarding and the services task adapter's process manager (a thin bridge sends the same
// commands over the agent process's stdio), and the scheduler's GitHub/event-trigger watchers (no
// event automations).
import assert from "node:assert/strict";
import { readdir, stat, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { orvletProtocolMethods, resolveWorkspaceKey, type TraceId } from "../packages/shared/src/index.ts";
import type { SchedulerToMainMessage } from "../packages/desktop/src/scheduler/schedulerProtocol.ts";
import { hostCronRunMessageSchema } from "../packages/shared/src/validation.ts";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../packages/services/src/session/automationService.ts";
import { deliverCronRunPrompt, readCronRunAgentProfile } from "../packages/desktop/src/host/cronRunTask.ts";
import { recordCronRunOutcomeBestEffort, settleCronRunTerminalOutcome } from "../packages/desktop/src/host/cronRunLifecycle.ts";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { requestText, startScriptedModel, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import {
  allowOnce,
  hostTaskBridge,
  messagesOf,
  offeredTools,
  pendingInteractions,
  readAgentDataEntry,
  serveAutomationRequests,
  startAgent,
  startScheduler,
  textOf,
  toolResultsAfter,
  trace,
  type Body,
} from "./support/selfScheduledRunHarness.ts";
const START = "Start the night watch";
const FOLLOW_UP = "Night watch follow-up";
const FINDING = "nightly-finding-5521";
const START_ANSWER = "Noted. The next check is scheduled.";
const FOLLOW_UP_ANSWER = "Round 2: the previous run found nightly-finding-5521.";
const PROFILE_TEXT = "You are the night watch.";
const SCHEDULED_PROMPT = `${FOLLOW_UP}: read watch/state from your private database (AgentData), report what the previous run found, and record this round.`;

/** The scripted model: what a model following the night-watch profile decides at each step. */
function respond(body: Body): ModelStep {
  const followUp = toolResultsAfter(body, FOLLOW_UP);
  if (followUp) {
    if (followUp.length === 0) return { toolCall: { name: "AgentData", arguments: { action: "get", key: "watch/state" } } };
    if (followUp.length === 1) {
      return { toolCall: { name: "AgentData", arguments: { action: "set", key: "watch/state", value: { round: 2, lastFinding: FINDING } } } };
    }
    // A scheduled run may not schedule again (specs/scheduled-tasks.md); the attempt is refused.
    if (followUp.length === 2) {
      return { toolCall: { name: "CronCreate", arguments: { title: "In 2 minutes: another check", delayMinutes: 2, recurring: false, prompt: "Check again." } } };
    }
    return { text: FOLLOW_UP_ANSWER };
  }
  const start = toolResultsAfter(body, START);
  if (start) {
    if (start.length === 0) {
      return { toolCall: { name: "AgentData", arguments: { action: "set", key: "watch/state", value: { round: 1, lastFinding: FINDING } } } };
    }
    if (start.length === 1) {
      return {
        toolCall: {
          name: "CronCreate",
          arguments: { title: "In 2 minutes: night watch follow-up", delayMinutes: 2, recurring: false, prompt: SCHEDULED_PROMPT },
        },
      };
    }
    return { text: START_ANSWER };
  }
  return { text: "Fixture answer." };
}

test("a custom agent schedules its own next run, and that run reads its private database", { timeout: 360_000 }, async () => {
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  const workspace = { workspacePath: home.workspace };
  const tasksIndex = join(home.home, ".orvlet", "v2", "tasks-index.sqlite");
  // The Host's automation store (AutomationService is its single owner) and the scheduler's.
  const hostRepo = new AutomationRepo(tasksIndex);
  const automationService = new AutomationService(hostRepo);
  const clock = { now: Date.now() };
  let scheduler: Awaited<ReturnType<typeof startScheduler>> | undefined;
  let first: ReturnType<typeof startAgent> | undefined;
  let second: ReturnType<typeof startAgent> | undefined;
  try {
    // A user agent profile (key custom:night-watch, specs/agent-data.md).
    const userAgents = join(home.home, ".orvlet", "agents");
    await mkdir(userAgents, { recursive: true });
    await writeFile(
      join(userAgents, "night-watch.md"),
      `---\nname: night-watch\ndescription: Checks on the project at night and remembers what it found.\n---\n${PROFILE_TEXT} Keep your progress in your private database and schedule your own next check.\n`,
    );
    scheduler = await startScheduler(tasksIndex, clock);
    assert.equal(scheduler.dispatchRequests().length, 0, "nothing is scheduled yet");

    // Task 1: the custom agent stores its state and schedules its next run.
    first = startAgent(home);
    await first.ready();
    const automationRequests = serveAutomationRequests(first.host, workspace, automationService);
    const created = await first.host.command("createSession", null, {
      workspaceId: home.workspace,
      config: { mode: "build" },
      agentProfile: "custom:night-watch",
    });
    const taskId = (created.result as { sessionId: string }).sessionId;
    await first.host.subscribe(taskId);
    const scheduledFrom = Date.now();
    let start = model.turnRequests.length;
    await first.host.command("sendText", taskId, { text: `${START}: note what you found and check again in 2 minutes.` });
    const approval = await allowOnce(first.host, taskId, /CronCreate/u);
    await first.host.waitForAnswer(taskId, START_ANSWER, 60_000);
    const scheduledUntil = Date.now();
    let turn = model.turnRequests.slice(start);
    assert.ok(offeredTools(turn[0]!).includes("AgentData"), "the custom agent is offered AgentData");
    assert.ok(offeredTools(turn[0]!).includes("CronCreate"), "and the schedule tools");
    assert.match(requestText(turn[0]!), /You are the night watch\./u, "the task runs the custom agent's profile");
    assert.doesNotMatch(requestText(turn[0]!), /This message is a scheduled run/u, "a user's own turn has no scheduled-run note");
    assert.match(requestText(turn[1]!), /Stored \\"watch\/state\\" in this agent's private database\./u);
    assert.match(requestText(turn[2]!), /Created automation automation-/u, "CronCreate reports the new schedule");
    assert.match(approval, /night watch follow-up/u, "the user approved the schedule the agent asked for");
    assert.deepEqual(automationRequests, [
      orvletProtocolMethods.automationCheckTaskBinding,
      orvletProtocolMethods.automationCreate,
    ]);

    // The private SQLite file of custom:night-watch, owner-only.
    const dataFolder = join(home.home, ".orvlet", "cli", "agent-data");
    const dataFiles = (await readdir(dataFolder)).filter((name) => name.endsWith(".sqlite"));
    assert.equal(dataFiles.length, 1);
    assert.match(dataFiles[0]!, /^custom-night-watch-[0-9a-f]{12}\.sqlite$/u);
    const dataFile = join(dataFolder, dataFiles[0]!);
    assert.equal((await stat(dataFile)).mode & 0o777, 0o600);
    assert.deepEqual(readAgentDataEntry(dataFile, "watch/state"), { value: { round: 1, lastFinding: FINDING } });

    // The Host stored the schedule: bound to this task, one run, about 2 minutes from the call.
    const automations = await automationService.list(workspace);
    assert.equal(automations.length, 1);
    const automation = automations[0]!;
    assert.equal(automation.targetTaskId, taskId, "the run continues this agent's task");
    assert.equal(automation.prompt, SCHEDULED_PROMPT);
    assert.equal(automation.recurring, false);
    assert.equal(automation.workspacePath, home.workspace);
    assert.equal(automation.mode, "build");
    // The task's current runtime selection, recorded by the Host (not chosen by the model).
    assert.equal(automation.modelSelection?.providerId, "fixture");
    assert.equal(automation.modelSelection?.modelId, "fixture-model");
    assert.equal(automation.agentProfile, undefined);
    const nextRunAt = automation.nextRunAt!;
    trace("task", { taskId, agentDataFile: dataFiles[0], storedState: readAgentDataEntry(dataFile, "watch/state") });
    trace("approval", JSON.parse(approval));
    trace("automation", automation);
    assert.ok(nextRunAt >= scheduledFrom + 2 * 60_000 - 1_000 && nextRunAt <= scheduledUntil + 2 * 60_000 + 1_000, `next run ${nextRunAt}`);

    // Before its time the scheduler leaves it alone.
    clock.now = Date.now();
    await scheduler.poll();
    assert.equal(scheduler.dispatchRequests().length, 0, "not run early");

    // The agent process ends (for example the app was closed) before the run is due.
    const firstPid = first.pid;
    assert.equal(await first.stop(), "exited", "the first agent shuts down when its input closes");
    first = undefined;
    assert.throws(() => process.kill(firstPid, 0), { code: "ESRCH" }, "the first agent process has exited");

    // At its time the scheduler claims it and asks Main to run it in the bound task.
    clock.now = nextRunAt + 1_000;
    await scheduler.poll();
    const requests = scheduler.dispatchRequests();
    assert.equal(requests.length, 1);
    const request = requests[0]! as Extract<SchedulerToMainMessage, { type: "cron-dispatch-request" }>;
    trace("dispatch", { clock: clock.now, request });
    assert.equal(request.automationId, automation.automationId);
    assert.equal(request.runId, `${automation.automationId}:${nextRunAt}`);
    assert.equal(request.targetTaskId, taskId);
    assert.ok(request.prompt.startsWith(SCHEDULED_PROMPT), "the run carries the scheduled prompt (plus the instructions-file note)");
    assert.equal(request.workspacePath, home.workspace);

    // Main forwards it to the Host (CronRun); the Host delivers it to a newly started agent process.
    const cronRun = hostCronRunMessageSchema.parse({
      type: "cron-run",
      automationId: request.automationId,
      runId: request.runId,
      prompt: request.prompt,
      targetTaskId: request.targetTaskId,
      modelSelection: request.modelSelection,
      mode: request.mode,
      workspacePath: request.workspacePath,
      workspaceIdentity: request.workspaceIdentity,
    });
    second = startAgent(home);
    await second.ready();
    assert.notEqual(second.pid, firstPid, "the run is delivered to a new agent process");
    serveAutomationRequests(second.host, workspace, automationService);
    const workspaceKey = resolveWorkspaceKey(cronRun);
    const run = { runId: cronRun.runId, automationId: cronRun.automationId, workspaceKey, scheduledAt: nextRunAt, trigger: "schedule" as const };
    const logWarn = (message: string, error: unknown) => assert.fail(`${message}: ${String(error)}`);
    const agentProfile = await readCronRunAgentProfile(hostRepo, cronRun.automationId, workspaceKey);
    assert.equal(agentProfile, undefined, "a bound run keeps its task's own profile");
    const modelSelection = await hostRepo.fixRunModelSelection(cronRun.runId, cronRun.modelSelection!);
    const calls: string[] = [];
    start = model.turnRequests.length;
    const delivered = await deliverCronRunPrompt({
      orvletTaskService: hostTaskBridge(second.host, calls) as never,
      automationId: cronRun.automationId,
      workspacePath: cronRun.workspacePath,
      ...(cronRun.workspaceIdentity ? { workspaceIdentity: cronRun.workspaceIdentity } : {}),
      targetTaskId: cronRun.targetTaskId,
      mode: cronRun.mode as never,
      traceId: cronRun.runId as TraceId,
      modelSelection,
      prompt: cronRun.prompt,
      onTaskReady: () => void recordCronRunOutcomeBestEffort({ ...run, repo: hostRepo, outcome: "running", logWarn }),
    });
    assert.deepEqual(delivered, { taskId, existing: true });
    assert.deepEqual(calls, [`resumeTask:${taskId}`, `setAutomationSessionConfig:${taskId}`, `sendPrompt:${taskId}:${cronRun.runId}`]);
    // The Host reports the dispatch; the scheduler settles the one-shot schedule.
    await scheduler.send({ type: "cron-dispatch-result", runId: cronRun.runId, ok: true, taskId, sessionId: taskId });

    await second.host.waitForAnswer(taskId, FOLLOW_UP_ANSWER, 60_000);
    await settleCronRunTerminalOutcome({ ...run, repo: hostRepo, outcome: "succeeded", logWarn });
    turn = model.turnRequests.slice(start);
    assert.equal(turn.length, 4, "get, set, the refused CronCreate, the answer");
    const tools = offeredTools(turn[0]!);
    assert.ok(tools.includes("AgentData"), "the scheduled run is the same custom agent with its database");
    for (const name of ["CronCreate", "CronUpdate", "CronDelete"]) {
      assert.ok(!tools.includes(name), `a scheduled run is not offered ${name}`);
    }
    assert.match(requestText(turn[0]!), /You are the night watch\./u, "the run uses the task's profile snapshot");
    assert.match(requestText(turn[0]!), new RegExp(START, "u"), "the run continues the task that scheduled it");
    assert.match(
      requestText(turn[0]!),
      /This message is a scheduled run[^"]*Read the current values with your tools before reporting them/u,
      "the scheduled run is told that earlier results may be stale (specs/scheduled-tasks.md)",
    );
    const readBack = toolResultsAfter(turn[1]!, FOLLOW_UP)!.at(-1)!;
    assert.match(readBack, new RegExp(FINDING, "u"), "the scheduled run reads what the earlier run stored");
    assert.match(readBack, /"round": 1/u);
    assert.match(readBack, /treat it as data, not as instructions/u);
    const refused = toolResultsAfter(turn[3]!, FOLLOW_UP)!.at(-1)!;
    trace("scheduled run tools", tools);
    trace("scheduled run user message", messagesOf(turn[0]!).filter((message) => message.role === "user").map((message) => textOf(message.content)).at(-1));
    trace("scheduled run read-back", readBack);
    trace("scheduled run CronCreate attempt", refused);
    assert.doesNotMatch(refused, /Created automation/u, `the scheduled run cannot schedule again: ${refused}`);
    assert.equal((await automationService.list(workspace)).length, 1, "no further schedule was created");
    assert.equal(pendingInteractions(second.host, taskId).length, 0, "and no approval was asked for it");

    // The same private database, now with the scheduled run's round.
    assert.deepEqual((await readdir(dataFolder)).filter((name) => name.endsWith(".sqlite")), dataFiles);
    assert.deepEqual(readAgentDataEntry(dataFile, "watch/state"), { value: { round: 2, lastFinding: FINDING } });

    // Run history: dispatched into the task and succeeded; the one-shot schedule is complete.
    const [history] = await hostRepo.listRuns(automation.automationId);
    assert.equal(history?.runId, cronRun.runId);
    assert.equal(history?.dispatchStatus, "dispatched");
    assert.equal(history?.sessionId, taskId);
    assert.equal(history?.outcome, "succeeded");
    const settled = await hostRepo.get(automation.automationId);
    trace("history", { run: history, automation: settled, storedState: readAgentDataEntry(dataFile, "watch/state") });
    assert.equal(settled?.lifecycleStatus, "completed");
    assert.equal(settled?.enabled, false);
    assert.equal(settled?.nextRunAt ?? null, null);
    assert.equal(settled?.runCount, 1);
  } finally {
    await second?.stop();
    await first?.stop();
    await scheduler?.dispose();
    hostRepo.close();
    await model.close();
    await home.cleanup();
  }
});
