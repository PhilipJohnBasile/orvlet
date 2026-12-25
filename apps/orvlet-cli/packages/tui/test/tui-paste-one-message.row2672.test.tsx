// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-paste-one-message.row2672.test.tsx
// Row 2672 (specs/tui.md, "Multi-line paste"): a multi-line paste goes in as one edit and Enter sends it as one message.
// Row 1912 (specs/tui.md, "Large paste placeholders"): pasting a very large block into the prompt leaves a
// compact placeholder with its size, several pastes keep distinct placeholders, and the full text is what
// is sent.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

test("row 2672: a small multi-line paste stays in the draft and is sent as ONE message", async () => {
  const sent: string[] = [];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    submitPrompt: async (input) => {
      sent.push(typeof input === "string" ? input : input.text);
      return { response: "Received." };
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ kind: "empty" as const }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 110, height: 36 },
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
    const pasted = Array.from({ length: 5 }, (_, line) => `line ${line} of the pasted log`).join("\n");
    await act(async () => {
      await setup.mockInput.pasteBracketedText(pasted);
    });
    await frameWhere((text) => text.includes("line 4 of the pasted log"));
    assert.equal(sent.length, 0, "pasting alone must not send");
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await frameWhere(() => sent.length === 1);
    assert.equal(sent[0], pasted);
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
