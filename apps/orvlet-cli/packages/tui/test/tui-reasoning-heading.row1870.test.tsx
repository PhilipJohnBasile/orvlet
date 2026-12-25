// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-reasoning-heading.row1870.test.tsx
// Row 1870 (specs/tui-v537-cli-refresh.md, "Reasoning heading in the status row"): while the model
// reasons, the status row shows the latest reasoning summary heading instead of only a spinner.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import { SessionEventType } from "@orvlet/contracts";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { appendReasoningDelta, latestReasoningHeading } from "../src/app-reasoning-heading.ts";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

test("the latest completed heading wins; partial lines and plain text are not headings", () => {
  assert.equal(latestReasoningHeading("**Reading the config**\nSome detail.\n**Planning edits**\nMore"), "Planning edits");
  assert.equal(latestReasoningHeading("## Checking tests\nbody"), "Checking tests");
  assert.equal(latestReasoningHeading("just prose, no heading"), undefined);
  assert.equal(latestReasoningHeading(`**${"x".repeat(200)}**`)?.endsWith("…"), true);
  const buffer = { value: "" };
  assert.equal(appendReasoningDelta(buffer, "**Reading the"), undefined, "an open line is not a heading yet");
  assert.equal(appendReasoningDelta(buffer, " config**"), "Reading the config", "a closed bold line counts at once");
  assert.equal(appendReasoningDelta(buffer, "\ndetail\n**Next step**\n"), "Next step");
});

test("the rendered status row shows the heading while reasoning and returns to the spinner hint after", async () => {
  let emit: ((payload: Record<string, unknown>) => void) | undefined;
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
    submitPrompt: async (_prompt, submit) => {
      emit = (payload) =>
        submit.onEvent?.({
          id: `evt-${++sequence}`,
          sessionId: "sess",
          type: SessionEventType.ModelStreaming,
          sequenceNumber: sequence,
          payload,
        } as never);
      return new Promise((resolve) => {
        finish = () => resolve({ response: "Done." });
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
    { width: 110, height: 34 },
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
  try {
    await act(async () => {
      await setup.mockInput.typeText("think hard");
      setup.mockInput.pressEnter();
    });
    await frameWhere((frame) => frame.includes("esc to interrupt"));
    await act(async () => {
      emit?.({ kind: "reasoning_start", assistantMessageId: "a1" });
      emit?.({ kind: "reasoning_delta", assistantMessageId: "a1", delta: "**Checking the migration plan**\n" });
    });
    const withHeading = await frameWhere((frame) => frame.includes("Checking the migration plan"));
    assert.match(withHeading, /Checking the migration plan \(esc to interrupt\)/u);
    await act(async () => {
      emit?.({ kind: "text_delta", assistantMessageId: "a1", delta: "Answer text" });
    });
    const after = await frameWhere((frame) => !frame.includes("Checking the migration plan (esc"));
    assert.ok(after.includes("esc to interrupt"));
    await act(async () => {
      finish?.();
    });
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
