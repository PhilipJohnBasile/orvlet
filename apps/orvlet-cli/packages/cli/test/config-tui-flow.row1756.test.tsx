// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/config-tui-flow.row1756.test.tsx
// Row 1756: the real terminal UI wired to the real command center: /config opens the searchable list,
// typing narrows it, Enter opens a setting, choosing a value applies it at once and a restart-only
// setting says so.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { PassThrough } from "node:stream";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../../tui/src/app.tsx";
import type { TuiOptions } from "../../tui/src/types.ts";
import { waitForFrameWhere } from "../../tui/test/support/frame-wait.ts";
import { createCommandCenter } from "../src/command-center/create.ts";

test("/config in the terminal UI: list, search, open, apply and the restart note", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-config-flow-"));
  try {
    const configPath = join(dir, "config.json");
    const tuiPath = join(dir, "tui.json");
    const submit = createCommandCenter({
      getApp: async () => ({ sessionId: "s", traceId: "t", submitPrompt: async () => ({ response: "model" }) }) as never,
      getMode: () => "build",
      tuiPreferencesPath: tuiPath,
      userConfigPath: configPath,
      resumeApp: async () => {
        throw new Error("not used");
      },
    } as never);
    const stream = new PassThrough() as unknown as NodeJS.WriteStream;
    const options: TuiOptions = {
      noColor: true,
      stderr: stream,
      stdout: stream,
      stdin: new PassThrough() as unknown as NodeJS.ReadStream,
      initialMode: "build",
      initialModel: "fixture/model-a",
      submitPrompt: ((prompt: unknown, submitOptions: unknown) => submit(prompt as never, submitOptions as never)) as never,
    };
    const setup = await testRender(
      React.createElement(TuiApp, {
        options,
        onExit: () => undefined,
        copySelection: async () => ({ kind: "empty" as const }) as never,
        hasCopyableSelection: () => false,
      }),
      { width: 120, height: 44 },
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
        await setup.mockInput.typeText("/config");
      });
      await frameWhere((frame) => frame.includes("/config"));
      await act(async () => {
        setup.mockInput.pressEnter();
      });
      const list = await frameWhere((frame) => frame.includes("Settings") && frame.includes("Vim mode"));
      assert.match(list, /Editing/u);
      await act(async () => {
        await setup.mockInput.typeText("history");
      });
      const filtered = await frameWhere((frame) => frame.includes("Save prompt history") && !frame.includes("Vim mode"));
      assert.match(filtered, /History size cap/u);
      assert.match(filtered, /restart required/u, "restart-only settings are marked in the list");
      await act(async () => {
        setup.mockInput.pressEnter();
      });
      await frameWhere((frame) => frame.includes("save-all") && frame.includes("none"));
      await act(async () => {
        setup.mockInput.pressArrow("down");
      });
      await act(async () => {
        setup.mockInput.pressEnter();
      });
      const done = await frameWhere((frame) => frame.includes("Saved; it takes effect after you restart the CLI"));
      assert.match(done, /Save prompt history: none\./u);
      assert.equal((JSON.parse(await readFile(configPath, "utf8")) as { history: { persistence: string } }).history.persistence, "none");
    } finally {
      await act(async () => {
        setup.renderer.destroy();
      });
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
