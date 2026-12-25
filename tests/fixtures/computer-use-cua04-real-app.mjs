// CUA04 replay through the real desktop (specs/computer-use.md, "App state"; row 778).
// CUA04 (v218) offered the Computer Use tools in a new task, listed two windows with list_apps and
// then timed out in get_app_state at Main's 25-second timeout. This replays that request order
// through the source desktop on a disposable home (Computer Use on, its normal Local Host and stdio
// agent, Main's real controller with its 25-second timeout, a built helper), driven by a scripted
// model, against disposable two-window apps compiled from
// tests/fixtures/computer-use-cua04-target.swift (ORVLET_CUA04_TARGET).
//
// ORVLET_CUA04_MODE=targets (default): the built helper against one target whose main thread hangs
// and one that answers every Accessibility call slowly (4 s), and Orvlet's own window. The model
// does not support images, so no screenshot is taken.
//
// ORVLET_CUA04_MODE=stalled-capture: a replay helper (ORVLET_CUA04_REPLAY_HELPER, built by
// scripts/build-cua04-replay-helpers.mjs) whose ScreenCaptureKit window listing never completes
// stands in for the built helper for this run only (the built helper is restored afterwards), the
// model supports images so get_app_state asks for a screenshot, and the target answers at once.
// ORVLET_CUA04_EXPECT=timeout (the helper before the round-3 capture deadline) expects CUA04's
// symptom: Main's 25-second timeout. ORVLET_CUA04_EXPECT=bounded (this helper) expects the tree
// with a screenshotError well before it. The stall replaces the capture: nothing is captured.
//
// Accessibility (and, for stalled-capture, Screen Recording) must already be granted: both are read
// without prompting first. Nothing asks for a permission and nothing sends input. The receipt
// keeps only the fixture apps' lines of the list_apps result.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { access, copyFile, rename, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";
import { fileURLToPath } from "node:url";
import { createAcpHome, startFakeModel } from "../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts";
import { createComputerUseHelperClient } from "../../packages/desktop/src/main/computerUse/computerUseHelperClient.ts";
import { approveOnceIfAsked, launchDesktop, quitDesktop, textOf, waitFor } from "./desktop-acceptance-helpers.mjs";

const root = fileURLToPath(new URL("../../", import.meta.url));
const helperPath = join(root, "packages/desktop/resources/computer-use/orvlet-computer-use");
const helperBackup = `${helperPath}.cua04-backup`;
const MODE = process.env.ORVLET_CUA04_MODE ?? "targets";
const EXPECT = process.env.ORVLET_CUA04_EXPECT ?? "bounded";
const replayHelper = process.env.ORVLET_CUA04_REPLAY_HELPER;
const targetExecutable = process.env.ORVLET_CUA04_TARGET;
assert.ok(["targets", "stalled-capture"].includes(MODE), `ORVLET_CUA04_MODE is targets or stalled-capture, not ${MODE}`);
assert.ok(["timeout", "bounded"].includes(EXPECT), `ORVLET_CUA04_EXPECT is timeout or bounded, not ${EXPECT}`);
assert.ok(targetExecutable, "Set ORVLET_CUA04_TARGET to the compiled computer-use-cua04-target.swift");
if (MODE === "stalled-capture") assert.ok(replayHelper, "Set ORVLET_CUA04_REPLAY_HELPER to a helper from scripts/build-cua04-replay-helpers.mjs");

// A run that ended before restoring the built helper left its backup: restore it first.
if (await stat(helperBackup).then(() => true, () => false)) await rename(helperBackup, helperPath);
await access(helperPath);
const APP = basename(targetExecutable);
const DONE = "CUA04 replay finished.";
const MAIN_TIMEOUT_MS = 25_000;

const probe = createComputerUseHelperClient({ executablePath: helperPath, logger: { info: () => {}, warn: () => {} } });
const permissions = await probe.request("permissions", {}, { timeoutMs: 10_000 });
await probe.terminate();
if (permissions?.accessibility !== true || (MODE === "stalled-capture" && permissions?.screenRecording !== true)) {
  console.log(JSON.stringify({ stopped: "A needed permission is not granted to this process tree; nothing was requested.", permissions }));
  process.exit(2);
}

function launchTarget(args) {
  const child = spawn(targetExecutable, args, { stdio: ["pipe", "pipe", "ignore"] });
  const events = [];
  createInterface({ input: child.stdout }).on("line", (line) => {
    try {
      events.push({ ...JSON.parse(line), atMs: Date.now() });
    } catch {
      // not an event
    }
  });
  return { child, events };
}

const model = await startFakeModel([]);
const fixture = await createAcpHome(
  model.port,
  undefined,
  MODE === "stalled-capture"
    ? { modelProperties: { contextWindow: 32_768, inputFormat: { supportsImage: true, supportsPdf: false, supportsVideo: false } } }
    : {},
);
const directory = fixture.home;
fixture.env.ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT = "1";
const report = {
  mode: MODE,
  ...(MODE === "stalled-capture" ? { expect: EXPECT, replayHelper } : {}),
  directory,
  permissions: { accessibility: permissions.accessibility, screenRecording: permissions.screenRecording },
  checks: [],
  errors: [],
  approvals: [],
  requests: [],
  passed: false,
};
const correlation = [];
let app, page, hung, slow, answering, swapped = false;
async function check(name) {
  report.checks.push(name);
  console.log(JSON.stringify({ check: name }));
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
}
const toolResults = () =>
  model.turnRequests.flatMap((body) =>
    (body.messages ?? []).filter((message) => message.role === "tool").map((message) => ({ id: message.tool_call_id, text: textOf(message.content) })),
  );
const resultOf = (id) => toolResults().find((entry) => entry.id === id)?.text;

/** Main's own correlation records for the agent helper: dispatch -> settled, and whether it timed out. */
function helperDurations() {
  const agent = correlation.filter((record) => record.role === "agent");
  return agent
    .filter((record) => record.detail === "event=dispatch")
    .map((dispatch) => {
      const same = (record) => record.instance === dispatch.instance && record.request === dispatch.request;
      const settled = agent.find((record) => same(record) && record.detail === "event=settled");
      return {
        instance: dispatch.instance,
        request: dispatch.request,
        ms: settled ? settled.monotonicMs - dispatch.monotonicMs : null,
        timedOut: agent.some((record) => same(record) && record.detail === "event=timeout"),
      };
    });
}

try {
  if (MODE === "stalled-capture") {
    // This run's helper is the replay helper; the built one is restored in `finally`.
    await copyFile(helperPath, helperBackup);
    swapped = true;
    await copyFile(replayHelper, helperPath);
    answering = launchTarget([]);
    await waitFor(() => answering.events.some((event) => event.event === "ready"), "target app ready");
    report.targets = { answering: { pid: answering.events.find((event) => event.event === "ready").pid } };
  } else {
    hung = launchTarget([]);
    slow = launchTarget(["--slow-all", "4"]);
    await waitFor(() => hung.events.some((event) => event.event === "ready") && slow.events.some((event) => event.event === "ready"), "target apps ready");
    report.targets = {
      hung: { pid: hung.events.find((event) => event.event === "ready").pid },
      slow: { pid: slow.events.find((event) => event.event === "ready").pid, slowAllSeconds: 4 },
    };
  }
  await writeFile(
    join(directory, ".orvlet/v2/setting.json"),
    JSON.stringify({
      chromiumHardwareAcceleration: false,
      settingsSyncFirstRunPromptHandled: true,
      memoryEnabled: false,
      computerUseEnabled: true,
      computerUseAllowedApps: [],
      lastWorkspaceSession: [{ kind: "local", workspacePath: fixture.workspace, workspacePurpose: "project" }],
      recentProjects: [fixture.workspace],
    }),
  );
  ({ app, page } = await launchDesktop(fixture, "Orvlet CUA04"));
  page.on("pageerror", (error) => report.errors.push(error.message));
  const mainPid = app.process().pid;
  for (const stream of [app.process().stdout, app.process().stderr]) {
    if (!stream) continue;
    createInterface({ input: stream }).on("line", (line) => {
      // Only the bounded correlation records (method-free ids and timings) are kept.
      const match = /\[computer-use\] helper-correlation role=(\w+) instance=(\d+) request=(\d+) (.*) monotonicMs=(\d+)/u.exec(line);
      if (match) correlation.push({ role: match[1], instance: Number(match[2]), request: Number(match[3]), detail: match[4], monotonicMs: Number(match[5]) });
    });
  }
  if (MODE === "stalled-capture") {
    model.script.push(
      { toolCall: { id: "list", name: "computer_use_list_apps", arguments: {} } },
      { toolCall: { id: "state", name: "computer_use_get_app_state", arguments: { app: `pid:${report.targets.answering.pid}` } } },
      { text: [DONE] },
    );
  } else {
    model.script.push(
      { toolCall: { id: "list", name: "computer_use_list_apps", arguments: {} } },
      { toolCall: { id: "hungState", name: "computer_use_get_app_state", arguments: { app: `pid:${report.targets.hung.pid}` } } },
      { toolCall: { id: "slowState", name: "computer_use_get_app_state", arguments: { app: `pid:${report.targets.slow.pid}` } } },
      { toolCall: { id: "ownState", name: "computer_use_get_app_state", arguments: { app: `pid:${mainPid}` } } },
      { text: [DONE] },
    );
    // The hung target stops answering now and stays hung for the whole replay.
    hung.child.stdin.write("hang 150\n");
    await waitFor(() => hung.events.some((event) => event.event === "hanging"), "target hanging");
  }
  await page.getByTestId("v4-composer-input").fill("List the apps, then read the state of the CUA04 target windows.");
  await page.getByTestId("v4-composer-input").press("Escape");
  await page.getByTestId("v4-composer-send").click();

  let seen = 0;
  const deadline = Date.now() + 240_000;
  while (Date.now() < deadline) {
    if (model.turnRequests.length > seen) {
      for (; seen < model.turnRequests.length; seen += 1) report.requests.push({ index: seen, atMs: Date.now() });
    }
    const panel = page.getByTestId("permission-panel");
    if (await panel.count()) {
      const text = await panel.innerText();
      report.approvals.push({ atMs: Date.now(), text: text.split("\n").slice(0, 4) });
      await approveOnceIfAsked(page);
    }
    if (await page.getByText(DONE, { exact: true }).count()) break;
    await delay(250);
  }
  await page.getByText(DONE, { exact: true }).first().waitFor({ timeout: 30_000 });

  const listed = resultOf("list") ?? "";
  report.listAppsFixtureLines = listed.split("\n").filter((line) => line.includes(APP));
  const targetCount = MODE === "stalled-capture" ? 1 : 2;
  assert.equal(report.listAppsFixtureLines.length, targetCount, `each target listed: ${JSON.stringify(report.listAppsFixtureLines)}`);
  for (const line of report.listAppsFixtureLines) {
    // Titles appear only with Screen Recording; the window server's order varies.
    const titled = line.includes("CUA04 target window A") && line.includes("CUA04 target window B");
    assert.ok(titled || /untitled window.*, untitled window/u.test(line), line);
  }
  assert.ok(!listed.includes(`pid ${mainPid}`) && !/Orvlet CUA04/u.test(listed), "Orvlet itself is left out of list_apps");
  await check("list_apps (no per-app approval) listed each target with its two windows, and left Orvlet out, as CUA04's list_apps saw two windows");

  const durations = helperDurations();
  report.helperRequests = durations;
  assert.ok(durations.length >= (MODE === "stalled-capture" ? 3 : 4), `Main's correlation records were read: ${JSON.stringify(durations)}`);
  report.slowestHelperRequestMs = Math.max(...durations.map((entry) => entry.ms ?? 0));

  if (MODE === "stalled-capture") {
    const state = resultOf("state") ?? "";
    report.results = { state: state.split("\n").slice(0, 6).join("\n") };
    const timedOut = durations.filter((entry) => entry.timedOut);
    if (EXPECT === "timeout") {
      // CUA04's symptom: list_apps answered, then get_app_state hit Main's 25-second timeout.
      assert.match(state, /\[timeout\]/u, state);
      assert.match(state, /timed out/u, state);
      assert.equal(timedOut.length, 1, `exactly one helper request timed out: ${JSON.stringify(durations)}`);
      assert.ok(timedOut[0].ms >= MAIN_TIMEOUT_MS - 100 && timedOut[0].ms < MAIN_TIMEOUT_MS + 2_000, JSON.stringify(timedOut[0]));
      await check(`CUA04 reproduced: with ScreenCaptureKit's listing held, get_app_state through Orvlet timed out at Main's 25 s (${timedOut[0].ms} ms) after list_apps answered`);
    } else {
      // This helper: the tree with a screenshotError before Main's timeout.
      assert.equal(timedOut.length, 0, JSON.stringify(durations));
      assert.doesNotMatch(state, /tool_use_error|\[timeout\]/u, state);
      assert.match(state, /Screenshot unavailable: Screen capture did not list the windows within 10 seconds/u, state);
      assert.match(state, /CUA04 target window A|CUA04 target window B/u, "the tree of the target window came back");
      const getAppState = durations.reduce((slowest, entry) => ((entry.ms ?? 0) > (slowest.ms ?? 0) ? entry : slowest));
      assert.ok(getAppState.ms >= 9_500 && getAppState.ms < 15_000, `the capture deadline ended get_app_state: ${JSON.stringify(getAppState)}`);
      await check(`Bounded: with ScreenCaptureKit's listing held, get_app_state answered its tree with a screenshotError in ${getAppState.ms} ms, before Main's 25 s`);
    }
  } else {
    report.results = {
      hungState: resultOf("hungState"),
      slowState: resultOf("slowState")?.split("\n").slice(0, 4).join("\n"),
      ownState: resultOf("ownState"),
    };
    // A tool failure reaches the model as `<tool_use_error>[code] message</tool_use_error>`.
    assert.match(report.results.hungState ?? "", /^(<tool_use_error>)?\[app_unresponsive\]/u, report.results.hungState);
    assert.doesNotMatch(report.results.hungState ?? "", /timed out/u);
    assert.match(resultOf("slowState") ?? "", /stopped answering|not answering|unresponsive/iu, resultOf("slowState"));
    assert.doesNotMatch(resultOf("slowState") ?? "", /tool_use_error|^\[/u, "the slow target returns a (partial) state, not an error");
    assert.match(report.results.ownState ?? "", /^(<tool_use_error>)?\[app_forbidden\]/u, report.results.ownState);
    await check("get_app_state: the hung target answered app_unresponsive, the slow target a partial tree marked as not answering, Orvlet's own window app_forbidden; none timed out");
    assert.ok(durations.every((entry) => !entry.timedOut && entry.ms !== null && entry.ms < MAIN_TIMEOUT_MS), JSON.stringify(durations));
    await check(`Every helper request of the replay settled before Main's 25 s timeout (slowest ${report.slowestHelperRequestMs} ms; ${durations.length} requests)`);
  }
  assert.deepEqual(report.errors, []);
  report.passed = true;
} catch (error) {
  report.failure = error.stack ?? String(error);
  report.results ??= MODE === "stalled-capture"
    ? { state: resultOf("state")?.slice(0, 400) }
    : { hungState: resultOf("hungState"), slowState: resultOf("slowState")?.slice(0, 400), ownState: resultOf("ownState") };
  report.helperRequests ??= helperDurations();
  if (page && !page.isClosed()) await page.screenshot({ path: join(directory, "failure.png") }).catch(() => {});
} finally {
  if (app) report.exitCode = await quitDesktop(app).catch((error) => String(error));
  if (swapped) {
    await rename(helperBackup, helperPath);
    report.builtHelperRestored = true;
  }
  for (const target of [hung, slow, answering]) {
    if (!target) continue;
    target.child.stdin.end();
    target.child.kill("SIGKILL");
  }
  await model.close();
  report.targetEvents = Object.fromEntries(
    Object.entries({ hung, slow, answering }).filter(([, target]) => target).map(([name, target]) => [name, target.events.map((event) => event.event)]),
  );
  report.correlation = correlation.filter((record) => record.role === "agent");
  await writeFile(join(directory, "receipt.json"), JSON.stringify(report, null, 2));
  console.log(JSON.stringify({ complete: true, mode: MODE, passed: report.passed, checks: report.checks.length, receipt: join(directory, "receipt.json") }));
}
if (!report.passed) process.exitCode = 1;
