// Run with: pnpm exec tsx --test tests/program-status-osc7501.row1637.test.ts
// specs/program-status-osc7501.md (ledger row 1637): the OSC 7501 codec, the Local Host's pane
// parser and status tracker turning reports into pane states with no screen detection available
// (the foreground program is not a known agent), clear, prompt drop, acknowledgement, and the
// herdr-compatible mapping of `failed`.
import assert from "node:assert/strict";
import test from "node:test";
import {
  PROGRAM_STATUS_QUERY,
  formatProgramStatus,
  isProgramStatusSupportReply,
  parseProgramStatus,
} from "../packages/shared/src/program-status.ts";
import { PaneNotificationParser } from "../packages/services/src/herd/domain/paneNotifications.ts";
import { PaneStatusTracker, type OrvletPaneSnapshot, type OrvletPaneView } from "../packages/services/src/herd/app/paneStatusTracker.ts";
import { herdrCompatibleStatus } from "../packages/services/src/herd/domain/herdView.ts";
import { renderVisibleScreen } from "../packages/services/src/herd/adapters/virtualScreen.ts";
import { terminalTextToLines } from "../packages/services/src/terminal/terminalOutputBuffer.ts";

const ESC = "\u001b";
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64");

test("formats reports exactly and round-trips through the parser", () => {
  const sequence = formatProgramStatus({ state: "blocked", kind: "permission", app: "orvlet", msg: "Orvlet needs your approval" });
  assert.equal(sequence, `${ESC}]7501;state=blocked:kind=permission:app=orvlet:msg=${b64("Orvlet needs your approval")}${ESC}\\`);
  assert.deepEqual(parseProgramStatus(sequence.slice(7, -2)), { state: "blocked", kind: "permission", app: "orvlet", msg: "Orvlet needs your approval" });
  assert.equal(PROGRAM_STATUS_QUERY, `${ESC}]7501;?${ESC}\\`);
  assert.equal(isProgramStatusSupportReply("?:states=idle,working"), true);
  assert.equal(parseProgramStatus("?"), null);
  assert.throws(() => formatProgramStatus({ state: "working", kind: "auth" }));
  assert.throws(() => formatProgramStatus({ state: "done", msg: "bad\nline" }));
  assert.throws(() => formatProgramStatus({ state: "done", app: "has space" }));
});

test("parser rules: trimming, unknown keys, last value wins, padding optional", () => {
  assert.deepEqual(parseProgramStatus(" state = working : extra=1 : state=done "), { state: "done" });
  assert.deepEqual(parseProgramStatus(`state=error:msg=${b64("x").replace(/=+$/u, "")}`), { state: "error", msg: "x" });
  assert.deepEqual(parseProgramStatus("state=working:progress=40:app=pi:id=a/b"), { state: "working", progress: 40, app: "pi", id: "a/b" });
  assert.deepEqual(parseProgramStatus("state=done:progress=40:kind=auth"), { state: "done" }, "progress and kind only with their states");
  assert.deepEqual(parseProgramStatus("bad pair:state=idle"), { state: "idle" });
  assert.deepEqual(parseProgramStatus("state=done:msg=!!!"), { state: "done" }, "a value outside the alphabet is a malformed pair, skipped");
});

test("a report that breaks a rule is discarded whole", () => {
  for (const body of [
    "",
    "app=pi",
    "state=paused",
    "state=working:progress=101",
    "state=blocked:kind=other",
    "state=done:app=" + "a".repeat(33),
    "state=done:id=" + Array.from({ length: 9 }, () => "x").join("/"),
    "state=done:msg=A",
    `state=done:msg=${b64("bell\u0007")}`,
    `state=done:title=${b64("t".repeat(193))}`,
    `state=done:msg=${b64("m".repeat(2049))}`,
    `state=done:${"k".repeat(17)}=1`,
    `state=done:msg=${"A".repeat(4100)}`,
  ]) {
    assert.equal(parseProgramStatus(body), null, JSON.stringify(body.slice(0, 60)));
  }
});

test("the pane parser hands valid 7501 reports and prompt marks to its callbacks only", () => {
  const reports: unknown[] = [];
  let prompts = 0;
  const parser = new PaneNotificationParser({ onProgramStatus: (report) => reports.push(report), onPrompt: () => (prompts += 1) });
  const working = formatProgramStatus({ state: "working", app: "orvlet" });
  // Split across chunks, with a BEL-terminated invalid report and a notification in between.
  const statuses = [
    ...parser.push(working.slice(0, 9)),
    ...parser.push(working.slice(9) + `${ESC}]7501;state=nope\u0007`),
    ...parser.push(`${ESC}]9;Orvlet: approval needed.\u0007${ESC}]133;A\u0007`),
  ];
  assert.deepEqual(reports, [{ state: "working", app: "orvlet" }]);
  assert.equal(prompts, 1);
  assert.deepEqual(statuses, ["blocked"], "the existing OSC 9 notification still works");
});

function harness() {
  const listeners = new Set<(data: string) => void>();
  const pane: OrvletPaneSnapshot = { terminalId: "7", workspaceKey: "/w", cwd: "/w", pid: 4242, raw: "", cols: 80, rows: 10 };
  let now = 1_000;
  const tracker = new PaneStatusTracker({
    listPanes: () => [pane],
    onDynamicData: (_id, listener) => {
      listeners.add(listener);
      return { dispose: () => listeners.delete(listener) };
    },
    visibleLines: terminalTextToLines,
    renderScreen: renderVisibleScreen,
    // A Node program: not a known agent, so no screen or title detection applies.
    foregroundCommand: async () => "node",
    setInterval: () => ({ cancel: () => undefined }),
    now: () => now,
  });
  let views: OrvletPaneView[] = [];
  tracker.watch((next) => (views = next));
  const emit = (data: string) => {
    for (const listener of listeners) listener(data);
  };
  return { tracker, emit, views: () => views, advance: (ms: number) => (now += ms) };
}

const status = (views: OrvletPaneView[]) => views.map((view) => [view.agent, view.status, view.message ?? null]);

test("OSC 7501 alone decides the pane's state: working, blocked, done, failed, idle and clear", async () => {
  const h = harness();
  await h.tracker.sample();
  assert.deepEqual(status(h.views()), [[null, "unknown", null]], "no agent is detected from the screen");
  const send = async (report: Parameters<typeof formatProgramStatus>[0]) => {
    h.emit(`plain output ${formatProgramStatus(report)} more`);
    return status(await h.tracker.sample());
  };
  assert.deepEqual(await send({ state: "working", app: "orvlet", msg: "Orvlet is working" }), [["orvlet", "working", "Orvlet is working"]]);
  assert.deepEqual(await send({ state: "blocked", kind: "permission", app: "orvlet", msg: "Needs approval" }), [["orvlet", "blocked", "Needs approval"]]);
  assert.deepEqual(await send({ state: "done", app: "orvlet" }), [["orvlet", "done", null]]);
  assert.deepEqual(await send({ state: "error", app: "orvlet", msg: "The turn failed" }), [["orvlet", "failed", "The turn failed"]]);
  assert.equal(herdrCompatibleStatus("failed"), "done", "herdr clients see failed as done");
  assert.deepEqual(await send({ state: "idle", app: "orvlet" }), [["orvlet", "idle", null]], "idle after a run stays idle");
  assert.deepEqual(await send({ state: "working" }), [["orvlet", "working", null]], "without app the known agent name is kept");
  assert.deepEqual(await send({ state: "clear" }), [[null, "unknown", null]], "clear hands the pane back to detection");
});

test("a new shell prompt drops working and blocked; done survives until viewed", async () => {
  const h = harness();
  await h.tracker.sample();
  h.emit(formatProgramStatus({ state: "working", app: "pi" }));
  assert.deepEqual(status(await h.tracker.sample()), [["pi", "working", null]]);
  h.emit(`${ESC}]133;A${ESC}\\$ `);
  assert.deepEqual(status(await h.tracker.sample()), [[null, "unknown", null]]);
  h.emit(formatProgramStatus({ state: "done", app: "pi" }));
  await h.tracker.sample();
  h.emit(`${ESC}]133;A${ESC}\\$ `);
  assert.deepEqual(status(await h.tracker.sample()), [["pi", "done", null]], "done survives a prompt");
  h.tracker.acknowledge("7");
  assert.deepEqual(status(await h.tracker.sample()), [["pi", "idle", null]], "viewing a done pane makes it idle");
});
