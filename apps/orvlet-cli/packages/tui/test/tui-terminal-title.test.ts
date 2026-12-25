import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { applyTuiPreferenceChanges, resolveTuiPreferences } from "../src/app-preferences.ts";
import { formatTuiTerminalTitle } from "../src/app-terminal-title.ts";
import type { TuiOptions, TuiSubmitPromptResult } from "../src/types.ts";

test("title fields use only selected state, a workspace basename, and fixed activity labels", () => {
  const state = {
    workspaceDirectory: "/private/parent/my-repo",
    model: "fixture/model",
    busy: false,
    approvalsWaiting: 0,
  };
  assert.equal(formatTuiTerminalTitle([], state), undefined);
  assert.equal(
    formatTuiTerminalTitle(["workspace", "model", "status"], state),
    "Orvlet · my-repo · fixture/model · Ready",
  );
  assert.equal(
    formatTuiTerminalTitle(["status", "workspace"], { ...state, busy: true }),
    "Orvlet · Working · my-repo",
  );
  assert.equal(
    formatTuiTerminalTitle(["status"], { ...state, busy: true, approvalsWaiting: 1 }),
    "Orvlet · Approval needed",
  );
  assert.equal(
    formatTuiTerminalTitle(["workspace"], { ...state, workspaceDirectory: "/" }),
    "Orvlet · Workspace",
  );
  const defaults = resolveTuiPreferences(undefined).preferences;
  assert.deepEqual(defaults.terminalTitle, []);
  const changed = applyTuiPreferenceChanges(defaults, { terminalTitle: ["workspace", "status"] });
  assert.deepEqual(changed.terminalTitle, ["workspace", "status"]);
  assert.deepEqual(applyTuiPreferenceChanges(changed, { terminalTitle: [] }).terminalTitle, []);
  assert.deepEqual(applyTuiPreferenceChanges(changed, { vimMode: true }).terminalTitle, [
    "workspace",
    "status",
  ]);
});

test("the rendered TUI updates title state, applies off/on preferences, excludes prompt content, and restores on unmount", async () => {
  const titles: (string | undefined)[] = [];
  const submitted: string[] = [];
  let finish: ((result: TuiSubmitPromptResult) => void) | undefined;
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    workspaceDirectory: "/private/parent/repo",
    initialModel: "fixture/model-a",
    preferences: { terminalTitle: ["workspace", "model", "status"] },
    setTerminalTitle: (title) => {
      titles.push(title);
    },
    submitPrompt: async (prompt) => {
      const text = typeof prompt === "string" ? prompt : prompt.text;
      submitted.push(text);
      if (text === "/title off")
        return { response: "Title disabled.", tuiPreferences: { terminalTitle: [] } };
      if (text === "/title status")
        return { response: "Title enabled.", tuiPreferences: { terminalTitle: ["status"] } };
      return new Promise((resolve) => {
        finish = resolve;
      });
    },
  };
  const setup = await testRender(
    React.createElement(TuiApp, {
      options,
      onExit: () => undefined,
      copySelection: async () => ({ status: "empty" }) as never,
      hasCopyableSelection: () => false,
    }),
    { width: 100, height: 30 },
  );
  try {
    await setup.waitFor(() => titles.at(-1) === "Orvlet · repo · fixture/model-a · Ready");
    await act(async () => {
      await setup.mockInput.typeText("private prompt never in title");
    });
    assert.deepEqual(titles, ["Orvlet · repo · fixture/model-a · Ready"]);
    await act(async () => {
      setup.mockInput.pressEnter();
    });
    await setup.waitFor(() => titles.at(-1) === "Orvlet · repo · fixture/model-a · Working");
    await act(async () => {
      finish?.({ response: "Answer.", model: "fixture/model-b" });
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    await setup.waitFor(() => titles.at(-1) === "Orvlet · repo · fixture/model-b · Ready");
    await act(async () => {
      await setup.mockInput.typeText("/title off");
    });
    await setup.waitForFrame((text) => text.includes("/title off"));
    await act(async () => {
      setup.mockInput.pressEnter();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    assert.deepEqual(submitted, ["private prompt never in title", "/title off"]);
    await setup.waitFor(() => titles.at(-1) === undefined);
    await act(async () => {
      await setup.mockInput.typeText("/title status");
    });
    await setup.waitForFrame((text) => text.includes("/title status"));
    await act(async () => {
      setup.mockInput.pressEnter();
      await new Promise((resolve) => setTimeout(resolve, 100));
    });
    assert.deepEqual(submitted, ["private prompt never in title", "/title off", "/title status"]);
    await setup.waitFor(() => titles.at(-1) === "Orvlet · Ready");
    assert.ok(titles.every((title) => !title?.includes("private") && !title?.includes("parent")));
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
  assert.equal(titles.at(-1), undefined);
});
