// Actual Electron + production scheduler acceptance for row 1365. The source is an independent
// Streamable HTTP MCP Events server bound only to 127.0.0.1; model responses are scripted locally.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createAcpHome,
  startFakeModel,
} from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { waitFor } from "./wave20-editor-library-helpers.mjs";
import {
  captureRow1365Identity,
  assertRow1365InvalidDeliveries,
  assertRow1365StaleGeneration,
  readRow1365AutomationId,
  createRow1365Automation,
  createRow1365Report,
  launchRow1365Desktop,
  openRow1365AutomationManager,
  readRow1365State,
  waitForRow1365ModelMarker,
  waitForRow1365RunCount,
  waitForRow1365Subscribe,
} from "./wave20-mcp-events-helpers.mjs";
import { assertRow1365CurrentProtocol, startRow1365McpEventsServer } from "./wave20-mcp-events-server.mjs";

assert.equal(process.platform, "darwin", "This runtime candidate is scoped to macOS");
assert.equal(
  process.arch,
  "arm64",
  "This runtime candidate requires the qualified Apple Silicon build",
);
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, "Provide an explicit retained run directory");

const defaultSourceRoot = fileURLToPath(new URL("../../", import.meta.url));
const sourceRoot = resolve(process.env.ORVLET_WAVE20_SOURCE_ROOT ?? defaultSourceRoot);
const desktopPath = resolve(
  process.env.ORVLET_WAVE20_DESKTOP_DIR ?? join(sourceRoot, "packages/desktop"),
);
const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT);
await mkdir(output, { recursive: true });

const TITLE = "Wave 20 local MCP event dispatch";
const PROMPT = "Inspect the local event request and report its fixture marker.";
const EVENT_NAME = "issue.created";
const ARGUMENTS = { repository: "row1365-local-fixture" };
const EVENT_ONE = "ROW1365_EVENT_ONE";
const EVENT_TWO = "ROW1365_EVENT_TWO";
const model = await startFakeModel([], {
  respond(body) {
    const serialized = JSON.stringify(body.messages ?? []);
    return serialized.includes("ROW1365_EVENT_")
      ? { text: ["ROW1365_AUTOMATION_RESPONSE"] }
      : undefined;
  },
});
const fixture = await createAcpHome(model.port);
// Seed only the disposable profile's completed onboarding and selected local workspace.
await writeFile(
  join(fixture.home, ".orvlet/v2/setting.json"),
  JSON.stringify({
    chromiumHardwareAcceleration: false,
    computerUseEnabled: false,
    settingsSyncFirstRunPromptHandled: true,
    lastWorkspaceSession: [
      { kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" },
    ],
    recentProjects: [fixture.workspace],
  }),
);
const eventServer = await startRow1365McpEventsServer();
const report = createRow1365Report({
  sourceRoot,
  desktopPath,
  output,
  fixture,
  eventServer,
  eventName: EVENT_NAME,
  eventArguments: ARGUMENTS,
});

let page;
let desktopSession;
let identityBefore;
let automationId;
const watchdog = setTimeout(() => desktopSession?.kill(), 420_000);
process.once("exit", () => desktopSession?.kill());

async function checkpoint(phase) {
  report.phase = phase;
  report.mcp = eventServer.summary();
  await writeFile(join(output, "run.json"), `${JSON.stringify(report, null, 2)}\n`);
  console.log(`wave20 MCP Events phase: ${phase}`);
}

async function launch() {
  desktopSession = await launchRow1365Desktop({
    fixture,
    sourceRoot,
    desktopPath,
    report,
  });
  page = desktopSession.page;
}

async function quit() {
  if (!desktopSession) return;
  await desktopSession.quit();
  desktopSession = undefined;
  page = undefined;
}

function recordCheck(name, detail) {
  report.checks.push({ name, passed: true, ...detail });
}


try {
  await checkpoint("capture-build-and-row-source-before");
  identityBefore = await captureRow1365Identity({ sourceRoot, desktopPath });
  report.build = identityBefore;
  await launch();

  await createRow1365Automation(page, {
    title: TITLE,
    prompt: PROMPT,
    serverUrl: eventServer.url,
    eventName: EVENT_NAME,
    args: ARGUMENTS,
    output,
  });
  const initialSubscription = await waitForRow1365Subscribe(eventServer, 0, "production scheduler's first MCP Events subscription");
  automationId = await readRow1365AutomationId(fixture.home, TITLE, fixture.workspace);
  assert.ok(automationId);
  const persistedInitial = await waitFor(async () => {
    const state = await readRow1365State(fixture.home, automationId);
    return JSON.parse(state.automation.event_state ?? "{}").mcpSubscription?.id === initialSubscription.id
      ? state : false;
  }, "the production subscribe result is committed to automation state", 15_000);
  assert.equal(persistedInitial.automation.workspace_path, fixture.workspace);
  assert.equal(persistedInitial.automation.workspace_key, fixture.workspace);
  assert.equal(persistedInitial.automation.enabled, 1);
  assert.deepEqual(JSON.parse(persistedInitial.automation.event_trigger), {
    kind: "mcp-event",
    serverUrl: eventServer.url,
    event: EVENT_NAME,
    arguments: ARGUMENTS,
  });
  assert.doesNotMatch(
    persistedInitial.automation.event_state ?? "",
    /whsec_/u,
    "delivery secret is not persisted",
  );
  assert.ok(initialSubscription);
  const initialProtocol = assertRow1365CurrentProtocol(eventServer, initialSubscription);
  const schemaProbes = await assertRow1365InvalidDeliveries({
    home: fixture.home, automationId, persistedInitial, eventServer, initialSubscription, model,
  });
  recordCheck("UI save and production subscribe", {
    automationId,
    subscriptionId: initialSubscription.id,
    callbackUrl: initialSubscription.url,
    protocol: initialProtocol,
    ...schemaProbes,
  });
  await checkpoint("subscribed-from-ui-created-automation");

  const requestCountBeforeFirst = model.turnRequests.length;
  const first = await eventServer.emit("row1365-event-1", "row1365-cursor-1", EVENT_ONE);
  assert.equal(first.status, 202);
  assert.deepEqual(first.body, { started: true });
  await waitForRow1365ModelMarker(
    model,
    EVENT_ONE,
    requestCountBeforeFirst,
    "first event task dispatch to the local scripted provider",
  );
  const firstRun = await waitForRow1365RunCount(
    fixture.home,
    automationId,
    1,
    "first MCP event run committed and task-owned",
  );
  assert.equal(firstRun.runs[0].workspace_key, fixture.workspace);
  const duplicate = await eventServer.emit("row1365-event-1", "row1365-cursor-1", EVENT_ONE);
  assert.equal(duplicate.status, 200);
  assert.deepEqual(duplicate.body, { duplicate: true });
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 1200));
  assert.equal(
    model.turnRequests.length,
    requestCountBeforeFirst + 1,
    "a repeated webhook-id dispatches no second turn",
  );
  const stateAfterFirst = await readRow1365State(fixture.home, automationId);
  const firstTasks = stateAfterFirst.tasks;
  assert.ok(firstTasks.some((task) => task.task_id === firstRun.runs[0].session_id));
  assert.ok(
    firstTasks.every(
      (task) =>
        task.workspace_key === fixture.workspace && task.workspace_path === fixture.workspace,
    ),
  );
  const eventState = JSON.parse(stateAfterFirst.automation.event_state);
  assert.equal(eventState.mcpCursor, "row1365-cursor-1");
  assert.ok(eventState.seenEventIds?.includes("row1365-event-1"));
  assert.doesNotMatch(JSON.stringify(eventState), /whsec_/u);
  await page.screenshot({ path: join(output, "mcp-event-first-dispatch.png"), fullPage: true });
  recordCheck("signed event dispatch and same-process duplicate suppression", {
    firstStatus: first.status,
    duplicateStatus: duplicate.status,
    runId: firstRun.runs[0].run_id,
    persistedCursor: eventState.mcpCursor,
  });
  await checkpoint("first-event-and-duplicate-qualified");

  const unsubscribesBeforeQuit = eventServer.calls.filter(
    (call) => call.method === "events/unsubscribe",
  ).length;
  await quit();
  await waitFor(
    () =>
      eventServer.calls.filter((call) => call.method === "events/unsubscribe").length >
      unsubscribesBeforeQuit,
    "scheduler sends unsubscribe while the enabled app session shuts down",
    30_000,
  );
  assert.equal(initialSubscription.active, false, "quit unsubscribed the initial callback generation");
  assert.ok(eventServer.calls.filter((call) => call.method === "events/unsubscribe")
    .slice(unsubscribesBeforeQuit).some((call) => call.subscriptionGeneration === initialSubscription.generation));
  await checkpoint("app-quit-before-restart");
  const subscribeCountBeforeRestart = eventServer.subscriptions.length;
  const sequenceBeforeRestart = eventServer.calls.at(-1)?.sequence ?? 0;
  await launch();
  const restartedSubscription = await waitForRow1365Subscribe(eventServer, subscribeCountBeforeRestart, "resumed app subscription after restart");
  assert.equal(restartedSubscription.id, initialSubscription.id, "same event identity resolves to same deterministic subscription");
  assert.equal(restartedSubscription.cursor, "row1365-cursor-1", "scheduler restart resumes from persisted delivery cursor");
  assert.notEqual(restartedSubscription.secret, initialSubscription.secret, "scheduler restart rotates in-memory delivery secret");
  assert.ok(restartedSubscription.generation > initialSubscription.generation);
  const restartProtocol = assertRow1365CurrentProtocol(eventServer, restartedSubscription, sequenceBeforeRestart);
  const staleProbes = await assertRow1365StaleGeneration({
    eventServer, initialSubscription, home: fixture.home, automationId, model,
  });
  const requestsBeforeReplay = model.turnRequests.length;
  const replay = await eventServer.emit("row1365-event-1", "row1365-cursor-1", EVENT_ONE);
  assert.equal(replay.status, 200);
  assert.deepEqual(
    replay.body,
    { duplicate: true },
    "replayed persisted event id is suppressed after app restart",
  );
  assert.equal(model.turnRequests.length, requestsBeforeReplay);
  recordCheck("restart, cursor resume, and durable replay suppression", {
    subscriptionId: restartedSubscription.id,
    cursorSent: restartedSubscription.cursor,
    secretRotated: true,
    replayStatus: replay.status,
    protocol: restartProtocol,
    ...staleProbes,
  });
  await checkpoint("restart-and-replay-qualified");

  const requestsBeforeSecond = model.turnRequests.length;
  const second = await eventServer.emit("row1365-event-2", "row1365-cursor-2", EVENT_TWO);
  assert.equal(second.status, 202);
  await waitForRow1365ModelMarker(
    model,
    EVENT_TWO,
    requestsBeforeSecond,
    "second event task dispatch to the local scripted provider",
  );
  const secondRun = await waitForRow1365RunCount(
    fixture.home,
    automationId,
    2,
    "second new MCP event run committed",
  );
  const secondTasks = secondRun.state.tasks;
  assert.equal(secondRun.runs.length, 2, "each distinct accepted event claims exactly one run");
  assert.equal(new Set(secondRun.runs.map((run) => run.session_id)).size, 2);
  assert.ok(secondRun.runs.every((run) => run.workspace_key === fixture.workspace));
  assert.ok(
    secondTasks.every(
      (task) =>
        task.workspace_key === fixture.workspace && task.workspace_path === fixture.workspace,
    ),
  );
  recordCheck("new event after restart dispatches once to the automation owner", {
    status: second.status,
    runIds: secondRun.runs.map((run) => run.run_id),
    workspaceKey: secondRun.runs[0].workspace_key,
  });
  await checkpoint("second-event-dispatched");

  await openRow1365AutomationManager(page);
  const unsubscribesBeforePause = eventServer.calls.filter(
    (call) => call.method === "events/unsubscribe",
  ).length;
  const currentCard = page.getByTestId("automation-card").filter({ hasText: TITLE }).first();
  await currentCard.getByTestId("automation-card-menu").click();
  await page.getByTestId("automation-action-toggle").click();
  await waitFor(
    async () => {
      const state = await readRow1365State(fixture.home, automationId);
      return state.automation?.enabled === 0 && state.automation?.lifecycle_status === "paused" ? state : false;
    },
    "UI pause disables event automation in Local Host storage",
    45_000,
  );
  await waitFor(
    () =>
      eventServer.calls
        .filter((call) => call.method === "events/unsubscribe")
        .slice(unsubscribesBeforePause)
        .some(
          (call) =>
            call.subscriptionGeneration === restartedSubscription.generation &&
            call.params.delivery?.url === restartedSubscription.url,
        ) && !restartedSubscription.active,
    "production events/unsubscribe after UI pause",
    90_000,
  );
  const requestsBeforeLate = model.turnRequests.length;
  let late;
  let lateVerification;
  try {
    late = await eventServer.emitUsing(
      restartedSubscription,
      "row1365-event-after-disable",
      "row1365-cursor-3",
      "ROW1365_DISABLED_LATE_EVENT",
    );
  } catch (error) {
    late = { transportError: error.code ?? error.message };
  }
  try {
    lateVerification = await eventServer.verifyUsing(restartedSubscription);
  } catch (error) {
    lateVerification = { transportError: error.code ?? error.message };
  }
  await new Promise((resolveDelay) => setTimeout(resolveDelay, 1500));
  assert.ok(
    late.status === 401 || late.transportError,
    "disabled callback is rejected or its loopback listener is closed",
  );
  assert.equal(
    model.turnRequests.length,
    requestsBeforeLate,
    "disabled event cannot dispatch another turn",
  );
  assert.ok(lateVerification.status === 401 || lateVerification.transportError, "paused generation cannot verify a callback");
  const finalState = await readRow1365State(fixture.home, automationId);
  assert.equal(finalState.automation.enabled, 0);
  assert.equal(finalState.automation.lifecycle_status, "paused");
  assert.ok(finalState.runs.filter((run) => run.trigger === "mcp-event").length === 2);
  const finalEventState = JSON.parse(finalState.automation.event_state ?? "{}");
  assert.doesNotMatch(JSON.stringify(finalEventState), /whsec_/u);
  assert.equal(finalEventState.mcpCursor, "row1365-cursor-2");
  assert.deepEqual(finalEventState.seenEventIds, ["row1365-event-2", "row1365-event-1"]);
  assert.equal(eventServer.subscriptions.filter((subscription) => subscription.active).length, 0);
  await page.screenshot({ path: join(output, "mcp-event-disabled.png"), fullPage: true });
  recordCheck("UI disable, unsubscribe, and late-delivery fencing", {
    disabled: finalState.automation.enabled === 0,
    lateRejected: late.status === 401 || Boolean(late.transportError),
    lateVerificationRejected: lateVerification.status === 401 || Boolean(lateVerification.transportError),
    unsubscribedGeneration: restartedSubscription.generation,
    runCount: finalState.runs.filter((run) => run.trigger === "mcp-event").length,
    activeSubscriptionCount: eventServer.subscriptions.filter((subscription) => subscription.active)
      .length,
  });

  report.finalState = {
    automation: {
      automationId: finalState.automation.automation_id,
      workspacePath: finalState.automation.workspace_path,
      workspaceKey: finalState.automation.workspace_key,
      enabled: finalState.automation.enabled,
      lifecycleStatus: finalState.automation.lifecycle_status,
      eventState: JSON.parse(finalState.automation.event_state ?? "{}"),
    },
    runs: finalState.runs,
    tasks: finalState.tasks,
  };
  report.mcp = eventServer.summary();
  assert.deepEqual(report.mcp.failures, [], "the strict modern MCP server saw no invalid protocol exchanges");
  assert.deepEqual(report.pageErrors, [], "renderer has no uncaught page errors");
  report.finalBuild = await captureRow1365Identity({ sourceRoot, desktopPath });
  assert.deepEqual(
    report.finalBuild.sourceHashes,
    identityBefore.sourceHashes,
    "row source stayed unchanged during the run",
  );
  assert.deepEqual(
    report.finalBuild.fixtureHashes,
    identityBefore.fixtureHashes,
    "the authored acceptance fixture stayed unchanged during the run",
  );
  assert.deepEqual(
    report.finalBuild.artifacts,
    identityBefore.artifacts,
    "all emitted assets stayed unchanged during the run",
  );
  report.passed = true;
  await checkpoint("passed");
} catch (error) {
  await page?.screenshot({ path: join(output, "failure.png"), fullPage: true }).catch(() => {});
  report.error =
    error instanceof Error
      ? { name: error.name, message: error.message, stack: error.stack }
      : String(error);
  await checkpoint("failed").catch(() => {});
  throw error;
} finally {
  clearTimeout(watchdog);
  await quit().catch((error) => console.error(`Electron cleanup failed: ${String(error)}`));
  await eventServer.close().catch(() => {});
  await model.close().catch(() => {});
  await fixture.cleanup().catch(() => {});
}
