// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-warnings.test.tsx
// specs/tui-warnings-viewer.md: the pure warning store and viewer-key rules, plus the viewer in
// OpenTUI's test renderer fed by a fake session event sink (no terminal, no model).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { SessionEventType, type SessionEvent } from "@orvlet/contracts";
import { readTuiPreferences, updateTuiPreferences } from "../../cli/src/tui-preferences/file.ts";
import { TuiApp } from "../src/app.tsx";
import {
  MAX_TUI_WARNINGS,
  addWarning,
  handleWarningsKey,
  openWarningsViewer,
  warningFromEvent,
  warningsFromStore,
  warningsStateToStore,
  warningsStatus,
  type TuiWarning,
} from "../src/app-warnings.ts";
import type { TuiOptions } from "../src/types.ts";

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const warning = (id: string, kept = false): TuiWarning => ({ id, severity: "warning", summary: `summary ${id}`, detail: `detail ${id}`, kept });
const key = (name: string, extra: { ctrl?: boolean } = {}) => ({ name, ...extra });

function event(id: string, payload: Record<string, unknown>, type: string = SessionEventType.ModelAnomalyWarning): SessionEvent {
  return { id, sessionId: "s1", type, timestamp: new Date(0), traceId: "t1", sequenceNumber: 1, payload } as unknown as SessionEvent;
}

test("warningFromEvent maps anomaly events and ignores others", () => {
  const budget = warningFromEvent(event("e1", { category: "tool_call_budget", severity: "warning", observedCount: 40, threshold: 30, warningInjected: true }));
  assert.equal(budget?.id, "e1");
  assert.match(budget!.summary, /many tool calls.*40, limit 30/u);
  assert.match(budget!.detail, /reminded the model/u);
  const repeated = warningFromEvent(event("e2", { category: "repeated_tool_call", severity: "info", toolName: "Read", observedCount: 3, warningInjected: false }));
  assert.match(repeated!.summary, /repeated the Read tool call \(3\)/u);
  assert.equal(repeated!.severity, "info");
  assert.match(repeated!.detail, /only noted/u);
  assert.equal(warningFromEvent(event("e3", {}, SessionEventType.TurnStarted)), undefined);
});

test("addWarning ignores a repeated id and caps the list, dropping unkept warnings first", () => {
  const one = addWarning([], warning("a"));
  assert.equal(addWarning(one, warning("a")), one);
  let list: readonly TuiWarning[] = [warning("keep", true)];
  for (let index = 0; index < MAX_TUI_WARNINGS + 5; index += 1) list = addWarning(list, warning(`w${index}`));
  assert.equal(list.length, MAX_TUI_WARNINGS);
  assert.equal(list[0]!.id, "keep", "the kept warning survives the cap");
  assert.ok(!list.some((entry) => entry.id === "w0"));
  let allKept: readonly TuiWarning[] = [];
  for (let index = 0; index < MAX_TUI_WARNINGS + 1; index += 1) allKept = addWarning(allKept, warning(`k${index}`, true));
  assert.equal(allKept.length, MAX_TUI_WARNINGS);
  assert.equal(allKept[0]!.id, "k1");
});

test("the viewer does not open on an empty list; the status line is singular or plural", () => {
  assert.equal(openWarningsViewer([]), undefined);
  assert.equal(warningsStatus(1), "1 warning. Type /warnings to review.");
  assert.equal(warningsStatus(2), "2 warnings. Type /warnings to review.");
});

test("keys choose, expand, keep and dismiss; closing dismisses reviewed unkept warnings only", () => {
  let list: readonly TuiWarning[] = [warning("a"), warning("b"), warning("c")];
  let viewer = openWarningsViewer(list)!;
  const press = (name: string) => {
    const result = handleWarningsKey(list, viewer, key(name));
    list = result.warnings;
    if (result.viewer) viewer = result.viewer;
    return result;
  };
  press("up");
  assert.equal(viewer.selected, 0, "Up stops at the first warning");
  press("down");
  press("down");
  press("down");
  assert.equal(viewer.selected, 2, "Down stops at the last warning");
  press("home");
  assert.equal(viewer.selected, 0);
  press("return");
  assert.deepEqual(viewer.expanded, ["a"]);
  press("space");
  assert.deepEqual(viewer.expanded, []);
  press("end");
  press("k");
  assert.equal(list[2]!.kept, true);
  assert.equal(press("d").used, false, "a kept warning is not dismissed by d");
  assert.equal(list.length, 3);
  press("home");
  press("d");
  assert.deepEqual(list.map((entry) => entry.id), ["b", "c"]);
  // A warning arriving while the viewer is open was not reviewed.
  list = addWarning(list, warning("late"));
  const closed = press("escape");
  assert.equal(closed.viewer, undefined);
  assert.deepEqual(list.map((entry) => entry.id), ["c", "late"]);
  assert.equal(list[0]!.kept, true);
  // Reopen: the kept one is listed; q closes and keeps it, un-keeping then closing drops it.
  viewer = openWarningsViewer(list)!;
  press("k");
  assert.equal(list[0]!.kept, false, "k toggles");
  press("q");
  assert.deepEqual(list.map((entry) => entry.id), ["late"].filter(() => false), "all reviewed, none kept: empty");
});

test("d on the last remaining warning closes the viewer; unknown and modified keys are unused", () => {
  const list = [warning("a")];
  const viewer = openWarningsViewer(list)!;
  const dismissed = handleWarningsKey(list, viewer, key("d"));
  assert.equal(dismissed.warnings.length, 0);
  assert.equal(dismissed.viewer, undefined);
  assert.equal(handleWarningsKey(list, viewer, key("x")).used, false);
  assert.equal(handleWarningsKey(list, viewer, key("k", { ctrl: true })).used, false);
});

test("the stored record keeps only kept display text and restores it marked kept", () => {
  const stored = warningsStateToStore([warning("a"), warning("b", true)], ["old", "old", "x"]);
  assert.deepEqual(stored.kept, [{ id: "b", severity: "warning", summary: "summary b", detail: "detail b" }]);
  assert.deepEqual(stored.dismissed, ["old", "x"]);
  assert.deepEqual(warningsFromStore(stored), [warning("b", true)]);
  assert.deepEqual(warningsFromStore(undefined), []);
});

type Setup = Awaited<ReturnType<typeof testRender>>;

async function frameWhere(setup: Setup, predicate: (frame: string) => boolean, label: string): Promise<string> {
  let frame = "";
  for (let attempt = 0; attempt < 150; attempt += 1) {
    await act(async () => sleep(60));
    await setup.renderOnce();
    frame = setup.captureCharFrame();
    if (predicate(frame)) return frame;
  }
  throw new Error(`${label} never matched:\n${frame}`);
}

test("/warnings opens the viewer: expand with Enter, keep with k, Esc dismisses the rest", async () => {  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const sinks: Array<(event: SessionEvent) => void> = [];
  const prompts: string[] = [];
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    terminalEnv: {},
    subscribeSessionEvents: (sink) => {
      sinks.push(sink);
      return () => undefined;
    },
    submitPrompt: async (prompt) => {
      prompts.push(typeof prompt === "string" ? prompt : prompt.text);
      return { response: "Done." };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, { options, onExit: () => undefined, copySelection: async () => ({ status: "empty" }) as never, hasCopyableSelection: () => false }),
    { width: 110, height: 34, exitOnCtrlC: false },
  );
  try {
    await frameWhere(setup, (text) => text.includes("Type a prompt"), "startup");
    await act(async () => setup.mockInput.typeText("/warnings"));
    await act(async () => setup.mockInput.pressEnter());
    await frameWhere(setup, (text) => text.includes("No warnings to review."), "empty report");
    await act(async () => {
      sinks[0]!(event("w1", { category: "tool_call_budget", severity: "warning", observedCount: 40, threshold: 30, warningInjected: true }));
      sinks[0]!(event("w2", { category: "repeated_tool_call", severity: "warning", toolName: "Read", observedCount: 3, threshold: 3, warningInjected: false }));
      sinks[0]!(event("w2", { category: "repeated_tool_call", severity: "warning", toolName: "Read", observedCount: 3, threshold: 3, warningInjected: false }));
    });
    await frameWhere(setup, (text) => text.includes("2 warnings. Type /warnings to review."), "status");
    await act(async () => setup.mockInput.typeText("/warnings"));
    await act(async () => setup.mockInput.pressEnter());
    const opened = await frameWhere(setup, (text) => text.includes("Warnings (2)"), "viewer");
    assert.match(opened, /> \+ The model made many tool calls/u);
    assert.match(opened, /\+ The model repeated the Read tool call/u);
    await act(async () => setup.mockInput.pressEnter());
    const expanded = await frameWhere(setup, (text) => text.includes("Orvlet also reminded the model"), "expanded");
    assert.match(expanded, /> - The model made many tool calls/u);
    await act(async () => setup.mockInput.pressArrow("down"));
    await act(async () => setup.mockInput.pressKey("k"));
    await frameWhere(setup, (text) => text.includes("[kept]"), "kept");
    await act(async () => setup.mockInput.pressEscape());
    await frameWhere(setup, (text) => !text.includes("Warnings (") && text.includes("1 warning. Type /warnings to review."), "closed");
    await act(async () => setup.mockInput.typeText("/warnings"));
    await act(async () => setup.mockInput.pressEnter());
    const again = await frameWhere(setup, (text) => text.includes("Warnings (1)"), "reopened");
    assert.match(again, /The model repeated the Read tool call.*\[kept\]/u);
    assert.doesNotMatch(again, /many tool calls/u);
    assert.deepEqual(prompts, [], "/warnings is never sent to the model");
  } finally {
    setup.renderer.destroy();
  }
});

test("kept warnings restore from a real tui.json and a dismissal is written back", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-tui-warnings-"));
  const path = join(dir, "tui.json");
  try {
    await updateTuiPreferences(path, {
      warnings: {
        kept: [{ id: "kept-1", severity: "warning", summary: "Old kept warning", detail: "Old detail." }],
        dismissed: ["dismissed-1"],
      },
    });
    const read = await readTuiPreferences(path);
    assert.equal(read.status, "ok");
    const stream = new PassThrough() as unknown as NodeJS.WriteStream;
    const sinks: Array<(event: SessionEvent) => void> = [];
    const options: TuiOptions = {
      noColor: true,
      stderr: stream,
      stdin: new PassThrough() as unknown as NodeJS.ReadStream,
      stdout: stream,
      initialMode: "build",
      initialModel: "fixture/model-a",
      terminalEnv: {},
      preferences: read.status === "ok" ? read.preferences : {},
      saveWarnings: (state) => {
        void updateTuiPreferences(path, { warnings: state });
      },
      subscribeSessionEvents: (sink) => {
        sinks.push(sink);
        return () => undefined;
      },
      submitPrompt: async () => ({ response: "Done." }),
    };
    const setup = await testRender(
      React.createElement(TuiApp, { options, onExit: () => undefined, copySelection: async () => ({ status: "empty" }) as never, hasCopyableSelection: () => false }),
      { width: 110, height: 34, exitOnCtrlC: false },
    );
    try {
      await frameWhere(setup, (text) => text.includes("1 warning. Type /warnings to review."), "restored warning");
      // A dismissed event id is ignored; a new event still appears.
      await act(async () => { sinks[0]!(event("dismissed-1", { category: "repeated_tool_call", severity: "warning", toolName: "Read" })); });
      await act(async () => sleep(100));
      await setup.renderOnce();
      assert.match(setup.captureCharFrame(), /1 warning\. Type \/warnings to review\./u);
      await act(async () => setup.mockInput.typeText("/warnings"));
      await act(async () => setup.mockInput.pressEnter());
      const opened = await frameWhere(setup, (text) => text.includes("Warnings (1)"), "restored viewer");
      assert.match(opened, /Old kept warning.*\[kept\]/u);
      // Un-keep then close: the reviewed warning is dismissed and the record is written.
      await act(async () => setup.mockInput.pressKey("k"));
      await act(async () => setup.mockInput.pressEscape());
      await frameWhere(setup, (text) => !text.includes("Warnings ("), "closed");
      let saved = await readTuiPreferences(path);
      for (let attempt = 0; attempt < 80; attempt += 1) {
        if (saved.status === "ok" && saved.preferences.warnings?.dismissed.includes("kept-1")) break;
        await act(async () => sleep(50));
        saved = await readTuiPreferences(path);
      }
      assert.equal(saved.status, "ok");
      assert.deepEqual(saved.preferences.warnings?.kept, []);
      assert.ok(saved.preferences.warnings?.dismissed.includes("kept-1"));
      await act(async () => { sinks[0]!(event("kept-1", { category: "tool_call_budget", severity: "warning", observedCount: 40 })); });
      await act(async () => sleep(100));
      await setup.renderOnce();
      assert.doesNotMatch(setup.captureCharFrame(), /warning\. Type \/warnings/u, "the dismissed id does not return");
    } finally {
      setup.renderer.destroy();
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
