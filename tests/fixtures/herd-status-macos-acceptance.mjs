// Opt-in macOS status acceptance with an isolated fake `claude`, AcpHome, and Herd socket API.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import { createAcpHome } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { launchDesktop, waitFor, desktopAppPath } from "./desktop-acceptance-helpers.mjs";
import {
  alive,
  C_FAKE_AGENT,
  collectRendererDiagnostics,
  configureFixtureHome,
  createHerdClient,
  createReceiptRecorder,
  createStatusEventWaiter,
  delay,
  findHerdSocketFile,
  resultOf,
  sendFakeCommand,
  statusSnapshot,
  waitForApiStatus,
  waitForFixtureAgentPane,
  waitForUiStatus,
} from "./herd-status-macos-helpers.mjs";
import { probeTerminalHost } from "../../packages/services/src/terminal/terminalHost/terminalHostClient.ts";
import { resolveTerminalHostDir } from "../../packages/services/src/terminal/terminalHost/terminalHostProtocol.ts";

assert.equal(process.platform, "darwin", "This fixture qualifies the macOS Electron product path");
assert.ok(process.env.ORVLET_FIXTURE_OUTPUT, "Explicit receipt directory required");

const output = resolve(process.env.ORVLET_FIXTURE_OUTPUT);
await mkdir(output, { recursive: true });

const report = {
  row: 1435,
  sourceCommit: execFileSync("git", ["rev-parse", "HEAD"], { encoding: "utf8" }).trim(),
  checks: [],
  eventFailures: [],
  phase: "prepare",
  passed: false,
};

const fixture = await createAcpHome(9);
const fakeBin = join(fixture.home, "fake-bin");
const fakeSource = join(fakeBin, "claude.c");
const fakeExecutable = join(fakeBin, "claude");
const fakePidPath = join(fixture.home, "fake-herd-agent.pid");
const herdFolder = join(fixture.home, ".orvlet", "herd");
const hostDir = resolveTerminalHostDir(join(fixture.home, ".orvlet"), "/private/tmp");

let app;
let page;
let api;
let hostClient;
let apiToken;
let agentPid;
let appChild;
let rendererErrors = [];
let appLog = "";
let appClosed = false;

function redact(value) {
  return apiToken ? String(value).replaceAll(apiToken, "[redacted]") : String(value);
}

const { persistReport, logCheck, phase, check } = createReceiptRecorder(
  output,
  report,
  () => apiToken,
);

const waitForExpectedStatusEvent = createStatusEventWaiter(() => api, report, logCheck);

try {
  await phase("prepare");
  await mkdir(fakeBin, { recursive: true });
  await writeFile(fakeSource, C_FAKE_AGENT);
  execFileSync(
    "cc",
    ["-std=c11", "-O2", "-Wall", "-Wextra", "-Werror", fakeSource, "-o", fakeExecutable],
    {
      encoding: "utf8",
      stdio: ["ignore", "pipe", "pipe"],
    },
  );
  await chmod(fakeExecutable, 0o700);

  await configureFixtureHome(fixture, fakeBin);

  report.home = fixture.home;
  report.hostDir = hostDir;
  report.fakeExecutable = fakeExecutable;
  report.buildMeta = JSON.parse(
    await readFile(join(desktopAppPath, "out/metadata/build-meta.json"), "utf8"),
  );
  const session = await launchDesktop(fixture, "Orvlet Herd status isolated acceptance");
  app = session.app;
  page = session.page;
  page.on("pageerror", (error) => rendererErrors.push(error.message));
  appChild = app.process();
  appChild.stdout?.on("data", (chunk) => {
    appLog += String(chunk);
  });
  appChild.stderr?.on("data", (chunk) => {
    appLog += String(chunk);
  });
  await phase("enable-settings-and-api");

  await page.keyboard.press("Meta+,");
  await page.getByRole("button", { name: "Terminal", exact: true }).click();
  await page.getByTestId("settings-terminal-keep-running").waitFor();
  await page.getByTestId("settings-terminal-keep-running").click();
  await page.getByTestId("settings-herd-keep-agents-running").click();
  await page.getByRole("button", { name: "Coding agents", exact: true }).click();
  await page.getByTestId("settings-herd-socket-api").click();
  const herdPaths = await findHerdSocketFile(herdFolder, waitFor);
  apiToken = (await readFile(herdPaths.tokenPath, "utf8")).trim();
  assert.ok(apiToken, "fixture socket token exists only in this process memory");
  api = createHerdClient(herdPaths.socketPath, apiToken);
  await api.connect();
  await check("Herd socket API enabled through Settings and authenticated in memory");
  await page.keyboard.press("Escape");

  await phase("start-fake-agent");
  await page.getByTestId("terminal-agent-open-claude-code").click();
  await page
    .locator(".xterm-rows")
    .getByText("ORVLET_FAKE_HERD_STATUS_ONLY")
    .waitFor({ timeout: 30_000 });
  agentPid = await waitFor(async () => {
    const value = Number(await readFile(fakePidPath, "utf8").catch(() => ""));
    return Number.isSafeInteger(value) && value > 1 ? value : false;
  }, "owned fake Claude executable PID");
  report.agentPid = agentPid;
  const comm = execFileSync("/bin/ps", ["-p", String(agentPid), "-o", "comm="], {
    encoding: "utf8",
  }).trim();
  assert.equal(
    basename(comm),
    "claude",
    `foreground executable should have the claude process name, got ${comm}`,
  );

  hostClient = await probeTerminalHost(hostDir);
  assert.ok(hostClient, "fixture terminal host is reachable through its private host directory");
  const hostSession = await waitFor(async () => {
    const matches = (await hostClient.list()).filter(
      (session) => session.agentId === "claude-code" && session.pid === agentPid,
    );
    return matches.length === 1 ? matches[0] : false;
  }, "the owned fake Claude terminal-host session");
  report.hostSessionId = hostSession.id;

  const paneIdentity = await waitForFixtureAgentPane(
    api,
    fixture.workspace,
    "ORVLET_FAKE_HERD_STATUS_ONLY",
  );
  report.paneId = paneIdentity.paneId;
  report.terminalId = paneIdentity.terminalId;
  assert.ok(report.terminalId, "the fixture agent.list pane has an API terminal identity");
  await check("real Electron tab and agent.list show the compiled fake claude process as Working", {
    paneId: report.paneId,
    terminalId: report.terminalId,
    hostSessionId: report.hostSessionId,
    agentPid,
  });
  report.initialWorkingApiStatus = await statusSnapshot(api, report.paneId);
  await waitForUiStatus(page, waitFor, "Working", "Working terminal tab");
  await page.screenshot({ path: join(output, "status-working.png") });

  resultOf(
    await api.request("events.subscribe", {
      subscriptions: [{ type: "pane.agent_status_changed", pane_id: report.paneId }],
    }),
    "events.subscribe",
  );

  await phase("generic-notification-exclusion");
  const beforeGenericEvents = api.events.length;
  await sendFakeCommand(api, report.paneId, "generic9");
  await delay(2_500);
  assert.deepEqual(await statusSnapshot(api, report.paneId), { pane: "working", agent: "working" });
  await waitForUiStatus(page, waitFor, "Working", "generic OSC 9 leaves tab Working");
  assert.equal(
    api.events
      .slice(beforeGenericEvents)
      .some((event) => ["blocked", "done"].includes(event.data?.agent_status)),
    false,
    "generic OSC 9 does not emit blocked or done status events",
  );
  await check("generic OSC 9 notification is ignored by the UI, pane.list, and agent.list");

  await phase("osc9-approval");
  const osc9EventIndex = api.events.length;
  await sendFakeCommand(api, report.paneId, "approval9");
  await waitForApiStatus(api, report.paneId, "blocked", "split OSC 9 approval status");
  await waitForUiStatus(page, waitFor, "Needs you", "OSC 9 approval shows Needs you");
  await waitForExpectedStatusEvent("blocked", osc9EventIndex, "OSC 9 approval");
  await page.screenshot({ path: join(output, "status-needs-you-osc9.png") });
  await check(
    "split OSC 9 fixed approval notification changes the visible tab and both Herd lists to blocked",
  );

  await phase("explicit-report-precedence-and-osc99");
  const reportEventIndex = api.events.length;
  resultOf(
    await api.request("pane.report_agent", {
      pane_id: report.paneId,
      source: "fixture-precedence",
      agent: "claude",
      state: "working",
    }),
    "pane.report_agent",
  );
  await waitForApiStatus(
    api,
    report.paneId,
    "working",
    "explicit report priority over prior notification",
  );
  await waitForUiStatus(page, waitFor, "Working", "explicit report sets Working");
  await waitForExpectedStatusEvent("working", reportEventIndex, "explicit report");

  const osc99EventIndex = api.events.length;
  await sendFakeCommand(api, report.paneId, "approval99");
  await delay(2_500);
  assert.deepEqual(await statusSnapshot(api, report.paneId), { pane: "working", agent: "working" });
  await waitForUiStatus(
    page,
    waitFor,
    "Working",
    "explicit report remains above newer OSC 99 notification",
  );
  await check("explicit pane.report_agent state wins over a newer split OSC 99 notification");

  const releaseEventIndex = api.events.length;
  resultOf(
    await api.request("pane.release_agent", {
      pane_id: report.paneId,
      source: "fixture-precedence",
    }),
    "pane.release_agent",
  );
  await waitForApiStatus(api, report.paneId, "blocked", "OSC 99 notification after report release");
  await waitForUiStatus(
    page,
    waitFor,
    "Needs you",
    "OSC 99 body notification shows Needs you after release",
  );
  await waitForExpectedStatusEvent("blocked", osc99EventIndex, "OSC 99 body approval");
  await waitForExpectedStatusEvent("blocked", releaseEventIndex, "status after report release");
  await page.screenshot({ path: join(output, "status-needs-you-osc99.png") });
  await check(
    "split OSC 99 body notification is retained beneath a report and applied when that report is released",
  );

  await phase("osc777-generic-action-exclusion");
  await sendFakeCommand(api, report.paneId, "refresh");
  await waitForApiStatus(
    api,
    report.paneId,
    "working",
    "later working screen clears blocked notification",
  );
  await waitForUiStatus(page, waitFor, "Working", "later work clears Needs you");
  const generic777EventIndex = api.events.length;
  await sendFakeCommand(api, report.paneId, "generic777");
  await delay(2_500);
  assert.deepEqual(await statusSnapshot(api, report.paneId), { pane: "working", agent: "working" });
  await waitForUiStatus(page, waitFor, "Working", "unsupported OSC 777 action leaves tab Working");
  assert.equal(
    api.events
      .slice(generic777EventIndex)
      .some((event) => ["blocked", "done"].includes(event.data?.agent_status)),
    false,
    "unsupported OSC 777 set-title action does not change status",
  );
  await check("generic OSC 777 set-title action carrying a fixed message is ignored");
  await page.screenshot({ path: join(output, "status-generic-osc777-ignored.png") });

  await phase("done-while-other-terminal-focused");
  await page.locator("[data-side-pane-add-trigger]").click();
  await page.locator('[data-side-pane-add-item="terminal"]').click();
  const agentTab = page
    .getByTestId("side-pane-tab-agent-status")
    .first()
    .locator('xpath=ancestor::*[@role="tab"]');
  await waitFor(
    async () => (await page.locator('[data-side-pane-tab-id][role="tab"]').count()) === 2,
    "a second side-pane terminal tab is created through the Add tab menu",
  );
  await waitFor(
    async () => (await agentTab.getAttribute("data-state")) === "inactive",
    "a second terminal is foreground",
  );
  const activeTab = page.locator('[data-side-pane-tab-id][role="tab"][data-state="active"]');
  assert.equal(await activeTab.count(), 1, "exactly one terminal tab is active");
  assert.equal(
    await activeTab.getByTestId("side-pane-tab-agent-status").count(),
    0,
    "the active terminal is not the agent tab",
  );
  await page.screenshot({ path: join(output, "status-other-terminal-foreground.png") });

  const finishEventIndex = api.events.length;
  await sendFakeCommand(api, report.paneId, "finish777");
  await waitForApiStatus(
    api,
    report.paneId,
    "done",
    "split OSC 777 done notification while other tab is active",
  );
  await waitForUiStatus(page, waitFor, "Done", "inactive agent tab shows Done");
  await waitForExpectedStatusEvent(
    "done",
    finishEventIndex,
    "done while another terminal is foreground",
  );
  await page.screenshot({ path: join(output, "status-done-other-terminal.png") });
  await check(
    "split OSC 777 notify action latches Done in pane.list and agent.list while another real terminal tab is active",
  );

  await phase("view-acknowledges-done");
  const idleEventIndex = api.events.length;
  await agentTab.click();
  await waitForUiStatus(page, waitFor, "Idle", "viewing the agent tab acknowledges done");
  await waitForApiStatus(
    api,
    report.paneId,
    "idle",
    "view acknowledgement reflected by both Herd lists",
  );
  await waitForExpectedStatusEvent("idle", idleEventIndex, "view acknowledgement");
  await page.screenshot({ path: join(output, "status-idle-after-view.png") });
  await check("viewing the done agent tab acknowledges it and returns its status to Idle");

  report.statusEvents = api.events;
  report.rendererErrors = rendererErrors;
  assert.deepEqual(rendererErrors, [], "Electron renderer reported no uncaught errors");
  if (report.eventFailures.length > 0) {
    throw new Error(`Herd status event gaps: ${report.eventFailures.join("; ")}`);
  }
  report.passed = true;
  await phase("complete");
} catch (error) {
  report.error = String(error?.stack ?? error);
  report.statusEvents = api?.events ?? [];
  report.rendererErrors = rendererErrors;
  report.failureUiDiagnostics = await collectRendererDiagnostics(page)
    .then((diagnostics) => JSON.parse(redact(JSON.stringify(diagnostics))))
    .catch((diagnosticError) => ({ error: String(diagnosticError?.message ?? diagnosticError) }));
  await page?.screenshot({ path: join(output, "failure.png") }).catch(() => undefined);
  await persistReport();
  throw error;
} finally {
  api?.close();
  hostClient?.close();
  if (app) {
    await app.close().catch(() => undefined);
    appClosed = Boolean(appChild && (appChild.exitCode !== null || appChild.signalCode !== null));
  }

  const ownedHost = await probeTerminalHost(hostDir).catch(() => null);
  if (ownedHost && !ownedHost.otherVersion) {
    await ownedHost.killAll().catch(() => undefined);
    ownedHost.close();
  }

  if (!agentPid) {
    const recordedPid = Number(await readFile(fakePidPath, "utf8").catch(() => ""));
    if (Number.isSafeInteger(recordedPid) && recordedPid > 1) agentPid = recordedPid;
  }
  if (agentPid && alive(agentPid)) {
    try {
      process.kill(agentPid, "SIGTERM");
    } catch {
      // The owned fake process may have exited during Host cleanup.
    }
    await waitFor(() => !alive(agentPid), "owned fake agent to stop", 5_000).catch(() => {
      if (alive(agentPid)) process.kill(agentPid, "SIGKILL");
    });
  }

  report.cleanup = {
    appClosed,
    fakeAgentStopped: agentPid ? !alive(agentPid) : true,
    fixtureHomeRemoved: false,
  };
  const safeLog = redact(appLog);
  if (safeLog.trim()) await writeFile(join(output, "app.log"), safeLog);
  await writeFile(
    join(output, "status-events.json"),
    redact(JSON.stringify(api?.events ?? report.statusEvents ?? [], null, 2)),
  );
  await fixture
    .cleanup()
    .then(() => {
      report.cleanup.fixtureHomeRemoved = true;
    })
    .catch((error) => {
      report.cleanup.homeCleanupError = String(error?.message ?? error);
    });
  report.statusEvents = api?.events ?? report.statusEvents ?? [];
  report.rendererErrors = rendererErrors;
  await persistReport();
}
