// Row 332, real-model gate (specs/agent-data.md "A self-scheduled run reads the agent's data").
//
// Same real parts as tests/agent-data-self-scheduled-run.test.ts (two agent processes, AgentData
// SQLite store, CronCreate, the Host's automation handler, the scheduler process code on a test
// clock, the Host's run delivery). The model is NOT scripted here: each step is decided by a real
// local model served by the user's llama-server, and the test only asserts what the agent did.
//
// Opt-in (loads a model):
//   ORVLET_TEST_LLAMA_SERVER=/opt/homebrew/bin/llama-server \
//   ORVLET_TEST_GGUF=$HOME/.orvlet/models/unsloth--Qwen3-30B-A3B-Instruct-2507-GGUF/Qwen3-30B-A3B-Instruct-2507-Q4_K_M.gguf \
//   pnpm exec tsx --test tests/agent-data-self-scheduled-run-real-model.test.ts
// llama-server listens on a free loopback port only and is killed by pid when the test ends. The
// context is 64k tokens because the Full prompt profile's first request is about 45k tokens.
//
// Between the two runs the test changes the stored value directly in the agent's SQLite file (as
// another task of the same agent would), so the conversation history is stale and only an
// AgentData read in the scheduled run can report the current value.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, mkdir, readdir, writeFile } from "node:fs/promises";
import { createServer as createNetServer } from "node:net";
import { join } from "node:path";
import test from "node:test";
import { DatabaseSync } from "node:sqlite";
import { resolveWorkspaceKey, type TraceId } from "../packages/shared/src/index.ts";
import type { SchedulerToMainMessage } from "../packages/desktop/src/scheduler/schedulerProtocol.ts";
import { hostCronRunMessageSchema } from "../packages/shared/src/validation.ts";
import { AutomationRepo } from "../packages/services/src/session/automationRepo.ts";
import { AutomationService } from "../packages/services/src/session/automationService.ts";
import { deliverCronRunPrompt, readCronRunAgentProfile } from "../packages/desktop/src/host/cronRunTask.ts";
import { recordCronRunOutcomeBestEffort, settleCronRunTerminalOutcome } from "../packages/desktop/src/host/cronRunLifecycle.ts";
import { createAcpHome } from "../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { startScriptedModel, type FakeHost, type ModelStep } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";
import {
  allowOnce,
  hostTaskBridge,
  messagesOf,
  offeredTools,
  pendingInteractions,
  serveAutomationRequests,
  startAgent,
  startScheduler,
  textOf,
  trace,
  type Body,
} from "./support/selfScheduledRunHarness.ts";

const LLAMA_SERVER = process.env.ORVLET_TEST_LLAMA_SERVER?.trim();
const GGUF = process.env.ORVLET_TEST_GGUF?.trim();

async function skipReason(): Promise<string | undefined> {
  if (!LLAMA_SERVER || !GGUF) return "set ORVLET_TEST_LLAMA_SERVER and ORVLET_TEST_GGUF (see the file header)";
  try {
    await access(LLAMA_SERVER, fsConstants.X_OK);
    await access(GGUF, fsConstants.R_OK);
  } catch {
    return "llama-server or the GGUF is not readable";
  }
  return undefined;
}

async function freePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const probe = createNetServer();
    probe.once("error", reject);
    probe.listen(0, "127.0.0.1", () => {
      const address = probe.address();
      probe.close(() => resolve(typeof address === "object" && address ? address.port : 0));
    });
  });
}

async function startLlama() {
  const port = await freePort();
  const child = spawn(LLAMA_SERVER!, ["-m", GGUF!, "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", "65536", "-ngl", "99", "-np", "1", "--no-webui"], {
    stdio: "ignore",
    detached: true,
  });
  const base = `http://127.0.0.1:${port}`;
  const started = Date.now();
  for (;;) {
    if (Date.now() - started > 240_000) throw new Error("llama-server did not become ready in 240 s");
    try {
      if ((await fetch(`${base}/health`)).ok) break;
    } catch {
      // not listening yet
    }
    await new Promise((done) => setTimeout(done, 500));
  }
  return {
    base,
    pid: child.pid!,
    stop: () => {
      try {
        process.kill(-child.pid!, "SIGKILL");
      } catch {
        child.kill("SIGKILL");
      }
    },
  };
}

const FINDING = "nightly-finding-5521";
/** Written into the agent's SQLite file between the runs; only an AgentData read can see it. */
const CHANGED_FINDING = "nightly-finding-8840";
const START_MESSAGE =
  `Start the night watch. Do these two things yourself with your tools: (1) save the finding "${FINDING}" under the key watch/state in your private database (AgentData); ` +
  `(2) schedule your own next check with CronCreate, one run only (not recurring), 2 minutes from now. The scheduled prompt must tell the next run to read the key watch/state from AgentData ` +
  `and report exactly what finding is stored there. When both are done, say so briefly.`;

/** One real model step: forwards the agent's request to llama-server and maps the first tool call or text. */
function realResponder(base: string, log: unknown[]) {
  return async (body: Body): Promise<ModelStep> => {
    const request = { ...body, stream: false, temperature: 0, max_tokens: 700 } as Record<string, unknown>;
    delete request.stream_options;
    const response = await fetch(`${base}/v1/chat/completions`, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(request) });
    const json = (await response.json()) as { choices?: Array<{ message?: { content?: string | null; tool_calls?: Array<{ function: { name: string; arguments: string } }> } }> };
    const message = json.choices?.[0]?.message;
    const call = message?.tool_calls?.[0];
    if (call) {
      let args: Record<string, unknown> = {};
      try {
        args = JSON.parse(call.function.arguments) as Record<string, unknown>;
      } catch {
        // an unparsable call is passed through as empty arguments; the tool reports the error
      }
      log.push({ tool: call.function.name, arguments: args });
      return { toolCall: { name: call.function.name, arguments: args } };
    }
    const text = (message?.content ?? "").replace(/<think>[\s\S]*?<\/think>/gu, "").trim() || "(no text)";
    log.push({ text });
    return { text };
  };
}

/** Replaces the finding in every stored value, as another task of the same agent would. */
function changeStoredFinding(file: string): number {
  const database = new DatabaseSync(file);
  try {
    const rows = database.prepare("SELECT key, value FROM entries").all() as Array<{ key: string; value: string }>;
    const update = database.prepare("UPDATE entries SET value = ?, updated_at = ? WHERE key = ?");
    let changed = 0;
    for (const row of rows) {
      if (!row.value.includes(FINDING)) continue;
      update.run(row.value.split(FINDING).join(CHANGED_FINDING), Date.now(), row.key);
      changed += 1;
    }
    return changed;
  } finally {
    database.close();
  }
}

function allEntries(file: string): Array<{ key: string; value: string }> {
  const database = new DatabaseSync(file, { readOnly: true });
  try {
    return database.prepare("SELECT key, value FROM entries").all() as Array<{ key: string; value: string }>;
  } finally {
    database.close();
  }
}

/** Approves every permission request until the task is idle (the user allows each once). */
async function runUntilIdle(host: FakeHost, sessionId: string, turnCount: () => number, afterTurns: number, timeoutMs: number) {
  const started = Date.now();
  let quietSince = 0;
  while (Date.now() - started < timeoutMs) {
    const pending = pendingInteractions(host, sessionId);
    if (pending.length > 0) {
      await allowOnce(host, sessionId, /permission/u).catch(() => undefined);
      quietSince = 0;
    } else if (turnCount() > afterTurns && host.control(sessionId)?.phase !== "running") {
      quietSince ||= Date.now();
      if (Date.now() - quietSince > 1_500) return;
    } else {
      quietSince = 0;
    }
    await new Promise((done) => setTimeout(done, 100));
  }
  throw new Error(`the task did not go idle within ${timeoutMs} ms`);
}

test("a real local model schedules its own next run, and that run reads its private database", { skip: await skipReason(), timeout: 1_500_000 }, async () => {
  const llama = await startLlama();
  const modelLog: unknown[] = [];
  const respond = realResponder(llama.base, modelLog);
  const model = await startScriptedModel((body) => respond(body), { reportedModel: "real-llama" });
  const home = await createAcpHome(model.port, undefined, { modelProperties: { promptProfile: "full" } });
  const workspace = { workspacePath: home.workspace };
  const tasksIndex = join(home.home, ".orvlet", "v2", "tasks-index.sqlite");
  const hostRepo = new AutomationRepo(tasksIndex);
  const automationService = new AutomationService(hostRepo);
  const clock = { now: Date.now() };
  let scheduler: Awaited<ReturnType<typeof startScheduler>> | undefined;
  let first: ReturnType<typeof startAgent> | undefined;
  let second: ReturnType<typeof startAgent> | undefined;
  try {
    const userAgents = join(home.home, ".orvlet", "agents");
    await mkdir(userAgents, { recursive: true });
    await writeFile(
      join(userAgents, "night-watch.md"),
      "---\nname: night-watch\ndescription: Checks on the project at night and remembers what it found.\n---\nYou are the night watch. Keep your progress in your private database (AgentData) and schedule your own next check with CronCreate.\n",
    );
    scheduler = await startScheduler(tasksIndex, clock);

    first = startAgent(home);
    await first.ready();
    const automationRequests = serveAutomationRequests(first.host, workspace, automationService);
    const created = await first.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" }, agentProfile: "custom:night-watch" });
    const taskId = (created.result as { sessionId: string }).sessionId;
    await first.host.subscribe(taskId);
    const scheduledFrom = Date.now();
    await first.host.command("sendText", taskId, { text: START_MESSAGE });
    await runUntilIdle(first.host, taskId, () => model.turnRequests.length, 0, 600_000);
    const scheduledUntil = Date.now();
    const run1Steps = modelLog.splice(0);
    trace("run 1 model steps", run1Steps);
    const run1Tools = run1Steps.filter((step): step is { tool: string; arguments: Record<string, unknown> } => "tool" in (step as object)).map((step) => step.tool);
    console.error(`[row332] run 1 model decisions: ${JSON.stringify(run1Steps)}`);
    assert.ok(offeredTools(model.turnRequests[0]!).includes("AgentData"));
    assert.ok(run1Tools.includes("AgentData"), `the model chose AgentData: ${run1Tools}`);
    assert.ok(run1Tools.includes("CronCreate"), `the model chose CronCreate itself: ${run1Tools}`);
    assert.ok(automationRequests.includes("automation/create"), `the Host handled the create: ${automationRequests}`);

    const dataFolder = join(home.home, ".orvlet", "cli", "agent-data");
    const dataFiles = (await readdir(dataFolder)).filter((name) => name.endsWith(".sqlite"));
    assert.equal(dataFiles.length, 1);
    const dataFile = join(dataFolder, dataFiles[0]!);
    const stored = allEntries(dataFile);
    console.error(`[row332] stored entries: ${JSON.stringify(stored)}`);
    assert.ok(stored.some((entry) => entry.value.includes(FINDING)), "the finding is in the agent's private database");

    const automations = await automationService.list(workspace);
    assert.equal(automations.length, 1);
    const automation = automations[0]!;
    console.error(`[row332] automation: ${JSON.stringify(automation)}`);
    assert.equal(automation.targetTaskId, taskId);
    assert.equal(automation.recurring, false);
    const nextRunAt = automation.nextRunAt!;
    assert.ok(nextRunAt >= scheduledFrom + 60_000 && nextRunAt <= scheduledUntil + 5 * 60_000, `next run ${nextRunAt} is about 2 minutes after the call`);

    clock.now = Date.now();
    await scheduler.poll();
    assert.equal(scheduler.dispatchRequests().length, 0, "not run early");

    const firstPid = first.pid;
    assert.equal(await first.stop(), "exited");
    first = undefined;
    assert.throws(() => process.kill(firstPid, 0), { code: "ESRCH" });

    // The agent's state changes while no run is active, so the history from run 1 is now stale.
    assert.ok(changeStoredFinding(dataFile) >= 1, "the stored finding was changed between the runs");
    assert.ok(allEntries(dataFile).some((entry) => entry.value.includes(CHANGED_FINDING)));
    assert.ok(!allEntries(dataFile).some((entry) => entry.value.includes(FINDING)));

    clock.now = nextRunAt + 1_000;
    await scheduler.poll();
    const requests = scheduler.dispatchRequests();
    assert.equal(requests.length, 1);
    const request = requests[0]! as Extract<SchedulerToMainMessage, { type: "cron-dispatch-request" }>;
    assert.equal(request.targetTaskId, taskId);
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
    assert.notEqual(second.pid, firstPid);
    serveAutomationRequests(second.host, workspace, automationService);
    const workspaceKey = resolveWorkspaceKey(cronRun);
    const run = { runId: cronRun.runId, automationId: cronRun.automationId, workspaceKey, scheduledAt: nextRunAt, trigger: "schedule" as const };
    const logWarn = (message: string, error: unknown) => assert.fail(`${message}: ${String(error)}`);
    await readCronRunAgentProfile(hostRepo, cronRun.automationId, workspaceKey);
    const modelSelection = await hostRepo.fixRunModelSelection(cronRun.runId, cronRun.modelSelection!);
    const calls: string[] = [];
    const turnsBefore = model.turnRequests.length;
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
    await scheduler.send({ type: "cron-dispatch-result", runId: cronRun.runId, ok: true, taskId, sessionId: taskId });
    await runUntilIdle(second.host, taskId, () => model.turnRequests.length, turnsBefore, 600_000);
    await settleCronRunTerminalOutcome({ ...run, repo: hostRepo, outcome: "succeeded", logWarn });

    const run2Steps = modelLog.splice(0);
    console.error(`[row332] run 2 prompt written by the model: ${JSON.stringify(automation.prompt)}`);
    console.error(`[row332] run 2 model decisions: ${JSON.stringify(run2Steps)}`);
    const turns = model.turnRequests.slice(turnsBefore);
    for (const name of ["CronCreate", "CronUpdate", "CronDelete"]) assert.ok(!offeredTools(turns[0]!).includes(name), `a scheduled run is not offered ${name}`);
    assert.ok(offeredTools(turns[0]!).includes("AgentData"));
    // The model read the changed finding back through AgentData get in the scheduled run.
    const run2Calls = run2Steps.filter((step): step is { tool: string; arguments: Record<string, unknown> } => "tool" in (step as object));
    assert.ok(
      run2Calls.some((step) => step.tool === "AgentData" && step.arguments.action === "get"),
      `the scheduled run called AgentData get: ${JSON.stringify(run2Calls)}`,
    );
    const lastTurn = turns.at(-1)!;
    // Only run 2 can see the changed value, so any tool result carrying it came from this run.
    const toolTexts = messagesOf(lastTurn).filter((message) => message.role === "tool").map((message) => textOf(message.content));
    assert.ok(toolTexts.some((text) => text.includes(CHANGED_FINDING)), `a tool result in the scheduled run carries the changed finding: ${toolTexts.join(" | ")}`);
    const finalText = (run2Steps.at(-1) as { text?: string }).text ?? "";
    assert.match(finalText, new RegExp(CHANGED_FINDING, "u"), `the run reports the changed finding: ${finalText}`);
    assert.doesNotMatch(finalText, new RegExp(FINDING, "u"), `the run does not report the stale finding: ${finalText}`);
    const [history] = await hostRepo.listRuns(automation.automationId);
    assert.equal(history?.dispatchStatus, "dispatched");
    assert.equal(history?.outcome, "succeeded");
    assert.equal((await hostRepo.get(automation.automationId))?.lifecycleStatus, "completed");
    console.error(`[row332] llama-server pid ${llama.pid} model ${GGUF}`);
  } finally {
    await second?.stop();
    await first?.stop();
    await scheduler?.dispose();
    hostRepo.close();
    llama.stop();
    await model.close();
    await home.cleanup();
  }
});
