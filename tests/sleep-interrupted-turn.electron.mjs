// Real Electron acceptance for ledger row 791 (specs/interrupted-turns.md, "Sleep"): a turn stalled
// by sleep shows the Interrupted notice and one click on Resume continues it exactly once.
//
// Run from the repository root after the CLI packages, `node scripts/build-desktop-agent-cli.mjs`
// and `pnpm --filter ./packages/desktop build:no-runtime-assets`:
//   node --import tsx tests/sleep-interrupted-turn.electron.mjs
//
// Two modes:
// - default (unattended): the power events are SYNTHETIC. The script emits `suspend` and `resume` on
//   Electron's `powerMonitor` inside the real Main process, so everything from Main's own listener
//   on is real (Main → each window's Local Host → agent CLI over stdio → sleep watch → marker →
//   stop → v4 snapshot → banner → Resume command → new model turn). The Mac never sleeps.
// - ORVLET_ROW791_REAL_SLEEP=1 (owner present): nothing is emitted. The script waits for the OS to
//   deliver real `suspend` and `resume` events while the owner puts the Mac to sleep (Apple menu →
//   Sleep) and wakes it, then runs the same checks and requires a `pmset -g log` Sleep followed by a
//   full Wake (event-type column only) that pair with those events (tests/fixtures/pmset-sleep-wake.mjs),
//   corroborated by a source that does not depend on the log's line layout (`pmset -g stats` Sleep
//   Count or `sysctl kern.sleeptime`). If those counters show a sleep the log parser missed, it fails
//   as `pmset-layout-unrecognized` and keeps the raw log lines of the window in pmset-window.txt.
//
// Isolated HOME and profile, `--use-mock-keychain`, a scripted OpenAI-compatible model on 127.0.0.1
// (a FIXTURE standing in for a provider whose connection went silent across sleep). No network, no
// Keychain, no microphone, camera or screen capture.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { promisify } from "node:util";
import { launchDesktop } from "./fixtures/desktop-session.mjs";
import {
  findSleepWakePair,
  osSleepEvidence,
  osSleepSnapshot,
  pmsetWindowLines,
  realSleepVerdict,
  sleepWakeEntries,
} from "./fixtures/pmset-sleep-wake.mjs";

const exec = promisify(execFile);
const REAL_SLEEP = process.env.ORVLET_ROW791_REAL_SLEEP === "1";
const output = process.env.ORVLET_ROW791_OUTPUT || `/tmp/orvlet-row791-${process.pid}`;
const STALL_PROMPT = "ROW791_STALL: run the long analysis.";
const STREAM_PROMPT = "ROW791_STREAM: stream a slow answer.";
const STALL_FIRST_CHUNK = "Starting the long analysis.";
const CONTINUED = "Continued after wake.";
const STREAM_DONE = "Slow stream finished.";
const SLEEP_REASON = "The Mac went to sleep while this turn was running.";
await mkdir(output, { recursive: true });

// ── Scripted model (fixture) ───────────────────────────────────────────────────────────────────
const requests = [];
const open = new Set();
function lastUserText(messages) {
  for (const message of [...(messages ?? [])].reverse()) {
    if (message.role !== "user") continue;
    const content = message.content;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) return content.map((part) => part.text ?? "").join("\n");
  }
  return "";
}
const model = createServer((request, response) => {
  void (async () => {
    const chunks = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString("utf8") || "{}");
    if (!String(request.url).includes("/chat/completions")) {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(JSON.stringify({ object: "list", data: [{ id: "fixture-model", object: "model" }] }));
      return;
    }
    const base = { id: "f", created: 1, model: "fixture-model", object: "chat.completion.chunk" };
    const offersTools = Array.isArray(body.tools) && body.tools.length > 0;
    if (!offersTools) {
      // Side requests (titles, summaries) answer at once.
      if (body.stream) {
        response.writeHead(200, { "content-type": "text/event-stream" });
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "Sleep fixture" }, finish_reason: null }] })}\n\n`);
        response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }] })}\n\n`);
        response.end("data: [DONE]\n\n");
      } else {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({ ...base, object: "chat.completion", choices: [{ index: 0, message: { role: "assistant", content: "Sleep fixture" }, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } }));
      }
      return;
    }
    const last = lastUserText(body.messages);
    const entry = { at: Date.now(), last: last.slice(0, 2_000), closedAt: undefined };
    requests.push(entry);
    response.writeHead(200, { "content-type": "text/event-stream" });
    const send = (delta, finish = null) =>
      response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`);
    const finish = () => {
      send({}, "stop");
      response.write(`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 } })}\n\n`);
      response.end("data: [DONE]\n\n");
    };
    response.on("close", () => {
      entry.closedAt = Date.now();
      open.delete(response);
    });
    open.add(response);
    if (last.includes("The user chose Resume")) {
      send({ role: "assistant", content: CONTINUED });
      finish();
    } else if (last.includes("ROW791_STREAM")) {
      // A turn that keeps making progress across the wake: one chunk per second for 30 seconds.
      for (let index = 0; index < 30 && !response.destroyed; index += 1) {
        send({ ...(index === 0 ? { role: "assistant" } : {}), content: `chunk ${index}. ` });
        await delay(1_000);
      }
      if (!response.destroyed) {
        send({ content: STREAM_DONE });
        finish();
      }
    } else if (last.includes("ROW791_STALL")) {
      // The provider accepted the request, sent one chunk, then went silent (a connection that
      // died across sleep). It never answers; only the client can end it.
      send({ role: "assistant", content: STALL_FIRST_CHUNK });
    } else {
      send({ role: "assistant", content: "Unexpected prompt." });
      finish();
    }
  })().catch(() => response.destroy());
});
model.listen(0, "127.0.0.1");
await once(model, "listening");

const report = {
  row: 791,
  mode: REAL_SLEEP ? "real-sleep (owner present)" : "synthetic powerMonitor events in the real Main process",
  startedAt: new Date().toISOString(),
  checks: [],
  measurements: {},
  errors: [],
  screenshots: [],
};
const check = (text) => {
  report.checks.push(text);
  console.log(`PASS ${text}`);
};

async function installPowerProbe(app) {
  // Records every power event Main receives (real or emitted) next to Main's own listeners.
  await app.evaluate(({ powerMonitor }) => {
    if (globalThis.__row791Power) return;
    globalThis.__row791Power = [];
    for (const name of ["suspend", "resume", "lock-screen", "unlock-screen"]) {
      powerMonitor.on(name, () => globalThis.__row791Power.push({ name, at: Date.now() }));
    }
  });
}
const powerEvents = (app) => app.evaluate(() => globalThis.__row791Power ?? []);

// powerd's sleep counters and the kernel's last sleep/wake time; neither reads a `pmset -g log` line.
async function takeOsSleepSnapshot() {
  const [stats, sysctl] = await Promise.all([
    exec("/usr/bin/pmset", ["-g", "stats"]),
    exec("/usr/sbin/sysctl", ["kern.sleeptime", "kern.waketime"]),
  ]);
  return osSleepSnapshot({ statsText: stats.stdout, sysctlText: sysctl.stdout });
}

async function sleepAndWake(app, label) {
  if (!REAL_SLEEP) {
    // Listener counts prove Main's own handlers are attached before anything is emitted.
    const listeners = await app.evaluate(({ powerMonitor }) => ({
      suspend: powerMonitor.listenerCount("suspend"),
      resume: powerMonitor.listenerCount("resume"),
    }));
    assert.ok(listeners.suspend >= 2 && listeners.resume >= 2, `Main power listeners attached: ${JSON.stringify(listeners)}`);
    await app.evaluate(({ powerMonitor }) => powerMonitor.emit("suspend"));
    await delay(1_500);
    await app.evaluate(({ powerMonitor }) => powerMonitor.emit("resume"));
    return { label, listeners, resumedAt: Date.now() };
  }
  const before = (await powerEvents(app)).length;
  console.log("\n================ OWNER STEP (row 791) ================");
  console.log("A turn is now running in the test window and its model has gone silent.");
  console.log("1. Put the Mac to sleep now: Apple menu → Sleep (do not just lock the screen).");
  console.log("2. Wait at least 15 seconds.");
  console.log("3. Wake the Mac (press a key or click) and unlock it.");
  console.log("The script continues by itself after the wake (it waits up to 10 minutes).");
  console.log("=======================================================\n");
  const deadline = Date.now() + 600_000;
  for (;;) {
    const events = (await powerEvents(app)).slice(before);
    const suspend = events.find((event) => event.name === "suspend");
    const resume = events.find((event) => event.name === "resume" && suspend && event.at >= suspend.at);
    if (suspend && resume) return { label, suspendAt: suspend.at, resumedAt: resume.at, events };
    if (Date.now() > deadline) throw new Error("No real suspend and resume within 10 minutes");
    await delay(1_000);
  }
}

let desktop;
try {
  desktop = await launchDesktop({
    modelPort: model.address().port,
    executablePath: process.env.ORVLET_PACKAGED_EXECUTABLE,
    name: "row791-sleep",
    launchTimeoutMs: 180_000,
    watchdogMs: REAL_SLEEP ? 1_200_000 : 420_000,
    extraEnv: { ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: "1" },
    // A real sleep locks the screen; the app lock (and its Touch ID prompt) stays off in this profile.
    setting: { appLockEnabled: false },
  });
  const { app, page } = desktop;
  await installPowerProbe(app);
  const toolRequests = () => requests.length;

  // ── 1. A running turn whose model goes silent ──
  await page.getByTestId("v4-composer-input").fill(STALL_PROMPT);
  await page.getByTestId("v4-composer-send").click();
  const deadline = Date.now() + 60_000;
  while (!requests.some((entry) => entry.last.includes("ROW791_STALL")) && Date.now() < deadline) await delay(200);
  const stalled = requests.find((entry) => entry.last.includes("ROW791_STALL"));
  assert.ok(stalled, "the turn's model request reached the fixture");
  await page.getByTestId("v4-stop").waitFor({ state: "visible", timeout: 30_000 });
  await page.getByTestId("v4-timeline").getByText(STALL_FIRST_CHUNK).first().waitFor({ timeout: 30_000 }).catch(() => {});
  check("A turn is running: its model request is open and the composer shows Stop");
  await page.screenshot({ path: join(output, "1-running.png") });
  report.screenshots.push(join(output, "1-running.png"));

  // ── 2. Sleep and wake ──
  const requestsBeforeWake = toolRequests();
  const osBefore = await takeOsSleepSnapshot();
  report.measurements.osSleepBefore = osBefore;
  const wake = await sleepAndWake(app, "stalled turn");
  report.measurements.stalledWake = wake;
  const banner = page.locator('[data-testid="interrupted-turn-banner"][data-interruption-reason="sleep"]');
  await banner.waitFor({ state: "visible", timeout: 90_000 });
  const bannerAt = Date.now();
  report.measurements.wakeToNoticeMs = bannerAt - wake.resumedAt;
  assert.ok(report.measurements.wakeToNoticeMs >= 15_000, `the notice waits for the 20 s grace (${report.measurements.wakeToNoticeMs} ms)`);
  const bannerText = await banner.innerText();
  assert.match(bannerText, /Interrupted\./u);
  assert.ok(bannerText.includes(SLEEP_REASON), bannerText);
  assert.equal(await page.getByTestId("interrupted-turn-resume").isEnabled(), true);
  check(`After the wake the turn is shown Interrupted with reason sleep ("${SLEEP_REASON}") ${Math.round(report.measurements.wakeToNoticeMs / 1000)} s after the wake`);
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 10_000 });
  for (let i = 0; i < 50 && stalled.closedAt === undefined; i += 1) await delay(100);
  assert.ok(stalled.closedAt !== undefined, "the stalled model request was closed by the client");
  assert.equal(toolRequests(), requestsBeforeWake, "no model request was sent between the wake and the notice");
  check("The stalled turn was stopped (Stop hidden, the silent model request closed) and nothing was sent to the model on its own");
  // The status bar's request item must not keep counting the stopped request as running.
  const requestsItem = page.locator('[data-testid="workspace-status-bar"] [data-status-bar-item="requests"]');
  report.measurements.visibilityState = await page.evaluate(() => document.visibilityState);
  // The bar re-reads when the task's phase changes (specs/status-bar.md); without that it could
  // show "1 running" next to the Interrupted notice until its next 2-second read.
  const stopHiddenAt = Date.now();
  let requestsText = "";
  const seenTexts = [];
  for (let i = 0; i < 100; i += 1) {
    requestsText = (await requestsItem.count()) > 0 ? await requestsItem.first().innerText() : "(no requests item)";
    if (seenTexts.at(-1) !== requestsText) seenTexts.push(requestsText);
    if (!/running/u.test(requestsText)) break;
    await delay(100);
  }
  report.measurements.statusBarRequestsAfterStop = requestsText;
  report.measurements.statusBarTextsAfterStop = seenTexts;
  report.measurements.statusBarSettledAfterStopHiddenMs = Date.now() - stopHiddenAt;
  assert.doesNotMatch(requestsText, /running/u, `the status bar still counts a running request: "${requestsText}"`);
  check(`The status bar no longer counts the stopped request as running ("${requestsText}")`);
  await page.screenshot({ path: join(output, "2-interrupted-sleep.png") });
  report.screenshots.push(join(output, "2-interrupted-sleep.png"));

  // ── 3. One click on Resume continues exactly once ──
  const requestsBeforeResume = toolRequests();
  await page.getByTestId("interrupted-turn-resume").click();
  await page.getByTestId("v4-timeline").getByText(CONTINUED, { exact: true }).first().waitFor({ timeout: 60_000 });
  await page.getByTestId("interrupted-turn-banner").waitFor({ state: "hidden", timeout: 10_000 });
  await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
  await delay(1_500);
  const continuation = requests.slice(requestsBeforeResume);
  assert.equal(continuation.length, 1, `Resume sent exactly one model request (got ${continuation.length})`);
  assert.match(continuation[0].last, /The user chose Resume/u);
  assert.match(continuation[0].last, /The computer went to sleep while the previous turn was running\./u);
  assert.equal(await page.getByTestId("interrupted-turn-resume").count(), 0, "no second Resume is offered");
  check("One click on Resume sent exactly one model request that names the sleep, the reply appeared and the notice is gone");
  await page.screenshot({ path: join(output, "3-continued.png") });
  report.screenshots.push(join(output, "3-continued.png"));

  // ── 4. Control: a turn that keeps streaming across the wake is left alone ──
  if (!REAL_SLEEP) {
    const before = toolRequests();
    await page.getByTestId("v4-composer-input").fill(STREAM_PROMPT);
    await page.getByTestId("v4-composer-send").click();
    const streamDeadline = Date.now() + 60_000;
    while (toolRequests() === before && Date.now() < streamDeadline) await delay(200);
    assert.ok(toolRequests() > before, "the streaming turn's model request reached the fixture");
    await page.getByTestId("v4-stop").waitFor({ state: "visible", timeout: 30_000 });
    await delay(2_000);
    const control = await sleepAndWake(app, "streaming turn");
    report.measurements.streamingWake = control;
    await page.getByTestId("v4-timeline").getByText(STREAM_DONE).first().waitFor({ timeout: 60_000 });
    await page.getByTestId("v4-stop").waitFor({ state: "hidden", timeout: 30_000 });
    assert.ok(Date.now() - control.resumedAt > 20_000, "the streaming turn outlived the 20 s grace period");
    assert.equal(await page.getByTestId("interrupted-turn-banner").count(), 0, "no notice for a turn with progress");
    assert.equal(toolRequests(), before + 1);
    check("Control: a turn that kept streaming across the wake finished normally with no notice");
  }

  report.measurements.powerEvents = await powerEvents(app);
  const logs = desktop.logs.join("");
  report.measurements.mainPowerLogLines = logs.split("\n").filter((line) => /\[power\]|power resumed/u.test(line)).slice(0, 20);
  assert.deepEqual(desktop.pageErrors, []);
  const osAfter = await takeOsSleepSnapshot();
  report.measurements.osSleepAfter = osAfter;
  const windowBounds = {
    suspendAt: wake.suspendAt ?? wake.resumedAt - 1_500,
    resumedAt: wake.resumedAt,
  };
  const evidence = osSleepEvidence(osBefore, osAfter, windowBounds);
  report.measurements.osSleepEvidence = evidence;
  if (!REAL_SLEEP) {
    // Recorded, not asserted: shows whether the OS slept while the synthetic events were emitted.
    console.log(`OS sleep during this synthetic run: ${evidence.slept} (Sleep Count delta ${evidence.sleepCountDelta})`);
  } else {
    const { stdout } = await exec("/usr/bin/pmset", ["-g", "log"], { maxBuffer: 256 * 1024 * 1024 });
    // Only the event-type column counts (Chrome's "Video Wake Lock" assertions are not wakes), and
    // the Sleep and the full Wake must pair with the powerMonitor suspend and resume seen above.
    const since = Date.parse(report.startedAt) - 60_000;
    const entries = sleepWakeEntries(stdout);
    report.measurements.pmsetSleepWake = entries.filter((entry) => entry.at >= since).slice(-20).map((entry) => entry.line);
    const pair = findSleepWakePair(entries, windowBounds);
    // The raw non-Assertions lines of the window, so the live layout can be checked after the run.
    const windowLines = pmsetWindowLines(stdout, { from: windowBounds.suspendAt - 120_000, to: windowBounds.resumedAt + 120_000 });
    await writeFile(join(output, "pmset-window.txt"), windowLines.join("\n") + "\n");
    report.measurements.pmsetWindowLineCount = windowLines.length;
    if (pair) report.measurements.pmsetPair = { sleep: pair.sleep.line, wake: pair.wake.line };
    const verdict = realSleepVerdict({ pair, evidence });
    report.measurements.realSleepVerdict = verdict;
    assert.ok(
      verdict.pass,
      `real-sleep verdict ${verdict.reason}: pmset pair ${pair ? "found" : "not found"}, OS counters ${JSON.stringify(evidence)}; ` +
        `raw window lines in ${join(output, "pmset-window.txt")}`,
    );
    check(`The OS logged a real Sleep (${pair.sleep.line.slice(0, 25)}) and Wake (${pair.wake.line.slice(0, 25)}) that pair with Main's suspend and resume (pmset -g log)`);
    check(
      `A source independent of the log layout agrees: Sleep Count +${evidence.sleepCountDelta}, kern.sleeptime in the window ${evidence.sleepTimeInWindow}`,
    );
  }
} catch (error) {
  report.errors.push(error.stack || String(error));
  if (desktop) await desktop.page.screenshot({ path: join(output, "failure.png") }).catch(() => {});
} finally {
  if (desktop) await desktop.close();
  for (const response of open) response.destroy();
  model.close();
  report.finishedAt = new Date().toISOString();
  report.home = desktop?.home;
  await writeFile(join(output, "receipt.json"), JSON.stringify(report, null, 2) + "\n");
  console.log(JSON.stringify(report, null, 2));
  if (report.errors.length) process.exitCode = 1;
}
