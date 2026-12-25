// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-recent-models-key.row1851.test.tsx
// Row 1851: a shortcut (Alt+M, the `recentModels` keymap action) opens the recent-models list.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { keyMatchesAction, resolveTuiKeymap } from "../src/app-keymap.ts";
import type { TuiOptions } from "../src/types.ts";
import { waitForFrameWhere } from "./support/frame-wait.ts";

test("recentModels is bound to alt+m by default and can be rebound", () => {
  const { keymap } = resolveTuiKeymap(undefined);
  assert.ok(keyMatchesAction(keymap, "recentModels", { name: "m", ctrl: false, meta: true, shift: false }));
  const custom = resolveTuiKeymap({ recentModels: ["ctrl+o"] });
  assert.ok(keyMatchesAction(custom.keymap, "recentModels", { name: "o", ctrl: true, meta: false, shift: false }));
  assert.match(resolveTuiKeymap({ recentModels: ["alt+v"] }).problem ?? "", /conflict/u);
});

test("Alt+M submits /model recent and shows the returned list, and is refused while a turn runs", async () => {
  const submitted: string[] = [];
  let finish: (() => void) | undefined;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "local/model-a",
    submitPrompt: async (prompt) => {
      const text = typeof prompt === "string" ? prompt : prompt.text;
      submitted.push(text);
      if (text === "/model recent") {
        return {
          response: "Choose a recent model.",
          selection: {
            emptyMessage: "No recent models.",
            items: [
              { command: "/model local/model-b", id: "local/model-b", primary: "local/model-b", meta: "current" },
              { command: "/model local/model-a", id: "local/model-a", primary: "local/model-a" },
            ],
            prompt: "Choose a recent model.",
            title: "Recent Models",
          },
        };
      }
      return new Promise((resolve) => {
        finish = () => resolve({ response: "Finished." });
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
    await act(async () => {
      await setup.mockInput.typeText("work on it");
    });
    await frameWhere((frame) => frame.includes("work on it"));
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await frameWhere((frame) => frame.includes("esc to interrupt"));
    await act(async () => setup.mockInput.pressKey("m", { meta: true }));
    await act(async () => new Promise((resolve) => setTimeout(resolve, 150)));
    assert.deepEqual(submitted, ["work on it"], "no /model while a turn runs");
    await act(async () => {
      finish?.();
    });
    await frameWhere((frame) => frame.includes("Finished.") && !frame.includes("esc to interrupt"));
    await act(async () => setup.mockInput.pressKey("m", { meta: true }));
    const frame = await frameWhere((text) => text.includes("Recent Models"));
    assert.deepEqual(submitted, ["work on it", "/model recent"]);
    assert.match(frame, /local\/model-b/u);
    assert.match(frame, /local\/model-a/u);
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
