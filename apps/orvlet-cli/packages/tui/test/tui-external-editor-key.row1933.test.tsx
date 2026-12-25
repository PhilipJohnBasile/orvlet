// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-external-editor-key.row1933.test.tsx
// Row 1933: Ctrl+G opens the draft in the external editor; with the setting on, the agent's last response
// goes along as commented-out context; the edited draft returns to the composer.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { lastAgentResponseText } from "../src/app-last-response.ts";
import { keyMatchesAction, resolveTuiKeymap } from "../src/app-keymap.ts";
import type { TuiEditDraftExternally, TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

test("Ctrl+G is the default editor key", () => {
  assert.ok(keyMatchesAction(resolveTuiKeymap(undefined).keymap, "editExternally", { name: "g", ctrl: true, meta: false, shift: false }));
});

test("the last response is the latest agent text, from parts or content", () => {
  assert.equal(lastAgentResponseText([]), undefined);
  assert.equal(
    lastAgentResponseText([
      { role: "agent", content: "old" },
      { role: "user", content: "question" },
      { role: "agent", content: "", parts: [{ type: "text", text: "From parts." }, { type: "text", text: "Second." }] },
      { role: "system", content: "notice" },
    ] as never),
    "From parts.\n\nSecond.",
  );
  assert.equal(lastAgentResponseText([{ role: "agent", content: "  plain  " }] as never), "plain");
});

async function run(preferences: TuiOptions["preferences"], editor: TuiEditDraftExternally) {
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    preferences,
    initialResult: {
      response: "",
      restoredMessages: [
        { role: "user", content: "Do it." },
        { role: "agent", content: "I renamed the module." },
      ],
    },
    submitPrompt: async () => ({ response: "ok" }),
    editDraftExternally: editor,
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
  return { setup, frameWhere };
}

test("with the setting on the editor gets the draft and the last response; the edit replaces the draft", async () => {
  const requests: Array<{ text: string; lastResponse?: string }> = [];
  const { setup, frameWhere } = await run({ editorLastResponse: true }, async (request) => {
    requests.push(request);
    return { status: "edited", text: "draft after editing" };
  });
  try {
    await act(async () => {
      await setup.mockInput.typeText("my first draft");
    });
    await frameWhere((frame) => frame.includes("my first draft"));
    await act(async () => setup.mockInput.pressKey("g", { ctrl: true }));
    const frame = await frameWhere((text) => text.includes("draft after editing"));
    assert.deepEqual(requests, [{ text: "my first draft", lastResponse: "I renamed the module." }]);
    assert.ok(!frame.includes("my first draft"), "the edited text replaced the draft");
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});

test("with the setting off only the draft goes to the editor, and a failure leaves the draft", async () => {
  const requests: Array<{ text: string; lastResponse?: string }> = [];
  const { setup, frameWhere } = await run(undefined, async (request) => {
    requests.push(request);
    return { status: "failed", reason: "The editor exited with code 1; the draft was kept." };
  });
  try {
    await act(async () => {
      await setup.mockInput.typeText("keep this draft");
    });
    await frameWhere((frame) => frame.includes("keep this draft"));
    await act(async () => setup.mockInput.pressKey("g", { ctrl: true }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 100)));
    assert.deepEqual(requests, [{ text: "keep this draft" }]);
    const frame = await frameWhere((text) => text.includes("keep this draft"));
    assert.match(frame, /keep this draft/u);
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
