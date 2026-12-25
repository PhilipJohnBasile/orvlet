// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/program-status.row1637.test.tsx
// specs/program-status-osc7501.md (ledger row 1637): the production TUI reports idle at start, then
// working, blocked on an approval, done, failed and a cancelled run with OSC 7501, never carrying
// prompt or error text, and sends nothing when reports are off.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import type { PermissionBrokerRequest } from "@orvlet/contracts";
import React, { act } from "react";
import { parseProgramStatus } from "../../../../../packages/shared/src/program-status.ts";
import { TuiApp } from "../src/app.tsx";
import type { TuiOptions } from "../src/types.ts";
import { tuiProgramState } from "../src/program-status-report.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 20)));

async function renderApp(extra: Partial<TuiOptions>) {
  const written: string[] = [];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    stdout: stream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    preferences: { notifications: { method: "off", when: "always" } },
    terminalEnv: {},
    programStatusReports: true,
    writeTerminalNotification: (sequence) => {
      if (sequence) written.push(sequence);
    },
    submitPrompt: async () => ({ response: "Fixture result." }),
    ...extra,
  };
  const setup = await testRender(
    React.createElement(TuiApp, { options, onExit: () => undefined, copySelection: async () => ({ kind: "empty" as const }), hasCopyableSelection: () => false }),
    { width: 110, height: 34 },
  );
  const frameWhere = (predicate: (frame: string) => boolean) =>
    waitForFrameWhere({
      step: async () => {
        await settle();
        await setup.renderOnce();
      },
      capture: () => setup.captureCharFrame(),
      predicate,
    });
  const submit = async (text: string) => {
    await act(async () => {
      await setup.mockInput.typeText(text);
      setup.mockInput.pressEnter();
    });
  };
  const states = () =>
    written
      .filter((sequence) => sequence.startsWith("\u001b]7501;"))
      .map((sequence) => parseProgramStatus(sequence.slice(7, -2)))
      .map((report) => (report ? [report.state, report.kind ?? null, report.app ?? null, report.msg ?? null] : null));
  return { setup, written, states, frameWhere, submit, destroy: () => setup.renderer.destroy() };
}

const approval = {
  requestId: "req-1637",
  sessionId: "sess_tui",
  toolCallId: "call-1637",
  toolName: "Bash",
  input: { command: "printf fixture", description: "Fixture approval 1637" },
  reason: "Fixture approval 1637",
  riskLevel: "medium",
} as unknown as PermissionBrokerRequest;

test("the state machine: approvals beat busy, then the turn's end", () => {
  assert.equal(tuiProgramState({ busy: true, approvalsWaiting: 1, ended: "idle" }), "blocked");
  assert.equal(tuiProgramState({ busy: true, approvalsWaiting: 0, ended: "done" }), "working");
  assert.equal(tuiProgramState({ busy: false, approvalsWaiting: 0, ended: "error" }), "error");
});

test("idle, working, blocked on an approval, done", async () => {
  let release: (() => void) | undefined;
  const app = await renderApp({
    submitPrompt: async (_prompt, options) => {
      await new Promise<void>((resolve) => (release = resolve));
      await options.requestPermission!(approval);
      return { response: "Fixture approvals answered." };
    },
  });
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    assert.deepEqual(app.states(), [["idle", null, "orvlet", null]]);
    await app.submit("SECRET PROMPT TEXT");
    await app.frameWhere(() => app.states().length >= 2);
    assert.deepEqual(app.states().at(-1), ["working", null, "orvlet", "Orvlet is working"]);
    release!();
    await app.frameWhere((text) => text.includes("Fixture approval 1637"));
    assert.deepEqual(app.states().at(-1), ["blocked", "permission", "orvlet", "Orvlet needs your approval"]);
    await act(async () => app.setup.mockInput.pressEnter());
    await app.frameWhere((text) => text.includes("Fixture approvals answered."));
    await app.frameWhere(() => app.states().at(-1)?.[0] === "done");
    // After the approval the run may report working again before it finishes (render batching).
    const states = app.states().filter((state, index, all) => !(index === 3 && state?.[0] === "working" && all.length === 5));
    assert.deepEqual(states, [
      ["idle", null, "orvlet", null],
      ["working", null, "orvlet", "Orvlet is working"],
      ["blocked", "permission", "orvlet", "Orvlet needs your approval"],
      ["done", null, "orvlet", "Orvlet finished the turn"],
    ]);
    assert.ok(app.written.every((sequence) => !sequence.includes("SECRET")), "no prompt text is reported");
  } finally {
    app.destroy();
  }
});

test("a failed turn reports error without the error text; a cancelled one reports idle", async () => {
  let mode: "fail" | "hang" = "fail";
  const app = await renderApp({
    submitPrompt: async (_prompt, options) => {
      if (mode === "fail") throw new Error("PRIVATE failure detail");
      return await new Promise((resolve) =>
        options.abortSignal.addEventListener("abort", () => resolve({ response: "Fixture interrupted." }), { once: true }),
      );
    },
  });
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    await app.submit("fail please");
    await app.frameWhere((text) => text.includes("PRIVATE failure detail"));
    await app.frameWhere(() => app.states().at(-1)?.[0] === "error");
    assert.deepEqual(app.states().at(-1), ["error", null, "orvlet", "The turn failed"]);
    assert.ok(app.written.every((sequence) => !sequence.includes("PRIVATE") && !Buffer.from(sequence).toString().includes("UFJJVkFURQ")));
    mode = "hang";
    await app.submit("cancel please");
    await app.frameWhere((text) => text.includes("esc to interrupt"));
    await act(async () => app.setup.mockInput.pressEscape());
    await app.frameWhere((text) => text.includes("Fixture interrupted."));
    await app.frameWhere(() => app.states().at(-1)?.[0] !== "working");
    assert.deepEqual(app.states().slice(-2), [
      ["working", null, "orvlet", "Orvlet is working"],
      ["idle", null, "orvlet", null],
    ]);
  } finally {
    app.destroy();
  }
});

test("reports off: nothing is written", async () => {
  const app = await renderApp({ programStatusReports: false });
  try {
    await app.frameWhere((text) => text.includes("Type a prompt"));
    await app.submit("anything");
    await app.frameWhere((text) => text.includes("Fixture result."));
    assert.deepEqual(app.states(), []);
  } finally {
    app.destroy();
  }
});
