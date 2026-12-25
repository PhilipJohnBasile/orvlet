// CUA04 replay on the helper wire (specs/computer-use.md, "App state"; row 778).
//
// CUA04 (v218, 2026-10-03) listed two windows of its target with list_apps, then get_app_state
// timed out at Main's 25 seconds; the target's state was never recorded. This replays that exact
// request pair (listApps, then getAppState as Main sends it) against a disposable two-window app
// (tests/fixtures/computer-use-cua04-target.swift) in every candidate state, with each helper
// binary given, and reports per run whether Main's 25-second timeout would have fired.
//
// Run (helpers are built binaries; the first one is normally the v218-era helper):
//   CUA04_TARGET=<compiled computer-use-cua04-target.swift> \
//   CUA04_HELPERS="v218=/path/to/old-helper,branch=packages/desktop/resources/computer-use/orvlet-computer-use" \
//   [CUA04_MODES="on-screen,slow-views,hang"] [CUA04_SCREENSHOT=both|true|false] \
//   node scripts/replay-cua04-get-app-state.mjs > replay.jsonl
//
// It never asks for a permission (the helper's non-prompting `permissions` is read first and the
// run stops without Accessibility), never sends input, and a screenshot is a window-filtered still
// of the fixture's own window only. Every process it starts is killed at the end of its run.
import { spawn } from "node:child_process";
import { createInterface } from "node:readline";
import { setTimeout as delay } from "node:timers/promises";

const MAIN_TIMEOUT_MS = 25_000;
const WAIT_MS = 70_000;
const target = process.env.CUA04_TARGET;
if (!target) throw new Error("Set CUA04_TARGET to the compiled tests/fixtures/computer-use-cua04-target.swift");
const helpers = (process.env.CUA04_HELPERS ?? "").split(",").filter(Boolean).map((pair) => {
  const [name, ...rest] = pair.split("=");
  return { name, path: rest.join("=") };
});
if (!helpers.length) throw new Error("Set CUA04_HELPERS to name=path[,name=path]");

const MODES = {
  "on-screen": [],
  "slow-views": ["--slow-views", "8"],
  "slow-all-2s": ["--slow-all", "2"],
  "slow-all-4s": ["--slow-all", "4"],
  "slow-all-5s": ["--slow-all", "5"],
  "slow-all-5.5s": ["--slow-all", "5.5"],
  hang: ["--hang", "60"],
  hidden: ["--hidden"],
  minimize: ["--minimize"],
  offscreen: ["--offscreen"],
  transparent: ["--transparent"],
  "ordered-out": ["--ordered-out"],
};
const modes = (process.env.CUA04_MODES ?? Object.keys(MODES).join(",")).split(",").filter(Boolean);
const screenshotChoice = process.env.CUA04_SCREENSHOT ?? "both";
const screenshots = screenshotChoice === "both" ? [false, true] : [screenshotChoice === "true"];

function lines(stream, onLine) {
  createInterface({ input: stream }).on("line", onLine);
}

async function launchTarget(args) {
  const child = spawn(target, args, { stdio: ["pipe", "pipe", "ignore"] });
  const events = [];
  lines(child.stdout, (line) => {
    try {
      events.push({ ...JSON.parse(line), atMs: Date.now() });
    } catch {
      // not an event
    }
  });
  const started = Date.now();
  while (!events.some((event) => event.event === "ready")) {
    if (Date.now() - started > 20_000) throw new Error(`target did not start: ${args.join(" ")}`);
    await delay(50);
  }
  if (args.includes("--hang")) {
    while (!events.some((event) => event.event === "hanging")) {
      if (Date.now() - started > 25_000) throw new Error("target did not start hanging");
      await delay(50);
    }
  }
  return { child, events, ready: events.find((event) => event.event === "ready") };
}

function startHelper(path) {
  const child = spawn(path, [], { stdio: ["pipe", "pipe", "pipe"] });
  const pending = new Map();
  let ready;
  const readyLine = new Promise((resolve) => (ready = resolve));
  const stderr = [];
  lines(child.stdout, (line) => {
    let message;
    try {
      message = JSON.parse(line);
    } catch {
      return;
    }
    if (message.type === "ready") ready(message);
    if (message.type === "response" && pending.has(message.id)) pending.get(message.id)(message);
  });
  lines(child.stderr, (line) => stderr.push({ line, atMs: Date.now() }));
  let nextId = 1;
  const request = (method, params, waitMs) =>
    new Promise((resolve) => {
      const id = nextId++;
      const started = Date.now();
      const timer = setTimeout(() => {
        pending.delete(id);
        resolve({ waitedOutMs: Date.now() - started });
      }, waitMs);
      pending.set(id, (message) => {
        clearTimeout(timer);
        pending.delete(id);
        resolve({ ...message, answeredMs: Date.now() - started, requestId: id });
      });
      child.stdin.write(`${JSON.stringify({ id, method, ...(params ? { params } : {}) })}\n`);
    });
  return { child, readyLine, request, stderr };
}

async function kill(child) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = new Promise((resolve) => child.once("exit", resolve));
  child.kill("SIGKILL");
  await Promise.race([exited, delay(3_000)]);
}

let stopped = false;
for (const mode of modes) {
  if (!MODES[mode]) throw new Error(`unknown mode ${mode}`);
  for (const screenshot of screenshots) {
    for (const helper of helpers) {
      if (stopped) break;
      const fixture = await launchTarget(MODES[mode]);
      const wire = startHelper(helper.path);
      const run = { mode, screenshot, helper: helper.name, mainTimeoutMs: MAIN_TIMEOUT_MS };
      try {
        const readyLine = await Promise.race([wire.readyLine, delay(10_000).then(() => null)]);
        if (!readyLine) throw new Error(`helper ${helper.name} did not start`);
        run.protocolVersion = readyLine.protocolVersion;
        const permissions = await wire.request("permissions", null, 10_000);
        if (permissions.result?.accessibility !== true) {
          console.log(JSON.stringify({ stopped: "Accessibility is not granted to this process tree; nothing was requested.", permissions: permissions.result }));
          stopped = true;
          break;
        }
        if (screenshot && permissions.result?.screenRecording !== true) {
          run.skipped = "Screen Recording is not granted; nothing was requested.";
          console.log(JSON.stringify(run));
          continue;
        }
        const listed = await wire.request("listApps", {}, 15_000);
        const entry = (listed.result?.apps ?? []).find((app) => app.pid === fixture.ready.pid);
        run.listApps = { answeredMs: listed.answeredMs, listed: Boolean(entry), windows: entry?.windows?.length ?? 0, onScreenWindows: entry?.windows?.filter((w) => w.onScreen).length ?? 0 };
        const state = await wire.request("getAppState", { app: `pid:${fixture.ready.pid}`, screenshot, maxElements: 400 }, WAIT_MS);
        if (state.waitedOutMs !== undefined) {
          run.getAppState = { answered: false, waitedMs: state.waitedOutMs, mainWouldTimeOut: true };
        } else {
          run.getAppState = {
            answered: true,
            answeredMs: state.answeredMs,
            mainWouldTimeOut: state.answeredMs >= MAIN_TIMEOUT_MS,
            ok: state.ok,
            ...(state.ok
              ? {
                  elements: state.result.elements?.length ?? 0,
                  truncated: state.result.truncated,
                  unresponsive: state.result.unresponsive ?? false,
                  screenshotTaken: Boolean(state.result.screenshot),
                  screenshotError: state.result.screenshotError?.code ?? null,
                  windowTitle: state.result.windowTitle ?? null,
                }
              : { error: state.error?.code, message: state.error?.message }),
          };
          const id = state.requestId;
          run.phases = wire.stderr.filter((record) => record.line.includes(`request=${id} `)).map((record) => record.line.replace(/^.*\] phase /u, ""));
        }
        run.targetEvents = fixture.events.filter((event) => event.event !== "ready").map((event) => event.event);
      } catch (error) {
        run.error = String(error?.message ?? error);
      } finally {
        await kill(wire.child);
        fixture.child.stdin.end();
        await kill(fixture.child);
      }
      console.log(JSON.stringify(run));
    }
  }
}
