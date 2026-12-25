// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-command-output-and-scroll.row1858-1921.test.tsx
// Row 1858: a setting controls how much command output the transcript shows, and changing it re-renders
// existing commands. Row 1921: a tui setting tunes mouse-wheel scroll speed, normalised across terminals.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import { SessionEventType } from "@orvlet/contracts";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { commandOutputLines } from "../src/app-command-output.ts";
import { applyTuiPreferenceChanges, DEFAULT_TUI_PREFERENCES, resolveTuiPreferences } from "../src/app-preferences.ts";
import {
  clampTuiScrollSpeed,
  createTuiScrollAcceleration,
  TUI_SCROLL_REFERENCE_INTERVAL_MS,
} from "../src/app-scroll-speed.ts";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

const OUTPUT = Array.from({ length: 12 }, (_, index) => `line ${index + 1}`).join("\n");

test("command output lines follow the level and say how many were left out", () => {
  assert.deepEqual(commandOutputLines(OUTPUT, 80, "off"), []);
  assert.deepEqual(commandOutputLines(OUTPUT, 80, "short"), ["line 1", "line 2", "line 3", "[truncated 9 lines]"]);
  assert.equal(commandOutputLines(OUTPUT, 80, "normal").length, 9);
  assert.equal(commandOutputLines(OUTPUT, 80, "normal").at(-1), "[truncated 4 lines]");
  assert.equal(commandOutputLines(OUTPUT, 80, "long").length, 12);
  assert.deepEqual(commandOutputLines("one\n\n\n", 80, "normal"), ["one"]);
});

test("preferences carry the command output level and scroll speed over the defaults", () => {
  assert.equal(DEFAULT_TUI_PREFERENCES.commandOutput, "normal");
  assert.equal(DEFAULT_TUI_PREFERENCES.scrollSpeed, 1);
  const resolved = resolveTuiPreferences({ commandOutput: "short", scrollSpeed: 2.5 }).preferences;
  assert.equal(resolved.commandOutput, "short");
  assert.equal(resolved.scrollSpeed, 2.5);
  assert.equal(applyTuiPreferenceChanges(resolved, { commandOutput: "long" }).scrollSpeed, 2.5);
});

test("scroll speed scales the multiplier and normalises dense event streams", () => {
  const clock = { now: 1000 };
  const accel = createTuiScrollAcceleration(2, () => clock.now);
  assert.equal(accel.tick(), 2, "the first event of a gesture is a full notch times the speed");
  clock.now += TUI_SCROLL_REFERENCE_INTERVAL_MS * 4;
  assert.equal(accel.tick(), 2, "a slow follow-up is a full notch again");
  clock.now += 2;
  const dense = accel.tick();
  assert.ok(dense < 2 && dense >= 0.5, `a dense event counts for less (${dense})`);
  clock.now += 1;
  assert.ok(accel.tick() >= 0.5, "never below a quarter of the speed");
  accel.reset();
  assert.equal(accel.tick(), 2);
  assert.equal(createTuiScrollAcceleration(0.5, () => 0).tick(), 0.5);
  assert.equal(clampTuiScrollSpeed(100), 8);
  assert.equal(clampTuiScrollSpeed(0), 0.25);
  assert.equal(clampTuiScrollSpeed(Number.NaN), 1);
});

test("changing the setting re-renders a command already in the transcript", async () => {
  let emit: ((type: string, payload: Record<string, unknown>) => void) | undefined;
  let finish: (() => void) | undefined;
  let sequence = 0;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    submitPrompt: async (prompt, submit) => {
      const text = typeof prompt === "string" ? prompt : prompt.text;
      if (text === "/output short") return { response: "Output short.", tuiPreferences: { commandOutput: "short" } };
      if (text === "/output off") return { response: "Output off.", tuiPreferences: { commandOutput: "off" } };
      emit = (type, payload) =>
        submit.onEvent?.({ id: `evt-${++sequence}`, sessionId: "sess", type, sequenceNumber: sequence, payload } as never);
      emit(SessionEventType.ToolCallScheduled, { toolCallId: "c1", toolName: "Bash", input: { command: "seq 12" } });
      emit(SessionEventType.ToolCallResult, { toolCallId: "c1", toolName: "Bash", result: { content: OUTPUT } });
      return new Promise((resolve) => {
        finish = () => resolve({ response: "Ran it." });
      });
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 40 },
  );
  const frameWhere = (predicate: (frame: string) => boolean) =>
    waitForFrameWhere({
      step: async () => {
        await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  const submit = async (text: string) => {
    await act(async () => {
      await setup.mockInput.typeText(text);
    });
    await frameWhere((frame) => frame.includes(text));
    await act(async () => {
      setup.mockInput.pressEnter();
    });
  };
  try {
    await submit("run seq");
    const normal = await frameWhere((frame) => frame.includes("line 8"));
    assert.ok(!normal.includes("line 9"), "normal shows eight lines");
    assert.match(normal, /\[truncated 4 lines\]/u);
    await act(async () => {
      finish?.();
    });
    await frameWhere((frame) => frame.includes("Ran it.") && !frame.includes("esc to interrupt"));
    await submit("/output short");
    const short = await frameWhere((frame) => frame.includes("[truncated 9 lines]") && !frame.includes("esc to interrupt"));
    assert.ok(!short.includes("line 4"), "short re-renders the existing command with three lines");
    await submit("/output off");
    const off = await frameWhere((frame) => !frame.includes("line 1\n") && !frame.includes("[truncated"));
    assert.ok(!off.includes("output:"));
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("the transcript scroll box uses the configured scroll speed", async () => {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    preferences: { scrollSpeed: 3 },
    submitPrompt: async () => ({ response: "ok" }),
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 30 },
  );
  try {
    await setup.renderOnce();
    const box = setup.renderer.root.findDescendantById("main-transcript") as unknown as
      | { scrollAcceleration: { tick(now?: number): number } }
      | undefined;
    assert.ok(box, "the transcript scroll box exists");
    assert.equal(box.scrollAcceleration.tick(1_000_000), 3);
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
