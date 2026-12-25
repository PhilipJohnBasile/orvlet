// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/tui/test/tui-terminal-title-action-required.row1860.test.tsx
// Row 1860 (specs/tui-v537-cli-refresh.md): the terminal title shows an action-required state while a
// turn waits for approval or input, even with no title fields chosen, and is restored afterwards.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { test } from "node:test";
import { testRender } from "@mbears/opentui-react/test-utils";
import type { PermissionBrokerRequest } from "@orvlet/contracts";
import React, { act } from "react";
import { TuiApp } from "../src/app.tsx";
import { formatTuiTerminalTitle } from "../src/app-terminal-title.ts";
import type { TuiOptions } from "../src/types.ts";

test("the action-required title is formatted for approvals and questions, with or without fields", () => {
  const base = { workspaceDirectory: "/w/repo", model: "m", busy: true, approvalsWaiting: 0 };
  assert.equal(formatTuiTerminalTitle([], base), undefined);
  assert.equal(formatTuiTerminalTitle([], { ...base, approvalsWaiting: 1 }), "Orvlet · Approval needed");
  assert.equal(
    formatTuiTerminalTitle([], { ...base, approvalsWaiting: 1, inputWaiting: true }),
    "Orvlet · Input needed",
  );
  assert.equal(
    formatTuiTerminalTitle(["workspace", "status"], { ...base, approvalsWaiting: 2, inputWaiting: true }),
    "Orvlet · repo · Input needed",
  );
});

test("a pending approval sets the title with no fields chosen and the title returns to unset after the decision", async () => {
  const titles: (string | undefined)[] = [];
  const stream = new PassThrough() as unknown as NodeJS.WriteStream;
  const request = {
    requestId: "req-title-1",
    sessionId: "sess_tui",
    toolCallId: "call-title-1",
    toolName: "Bash",
    input: { command: "printf title", description: "Fixture approval" },
    reason: "Fixture approval",
    riskLevel: "medium",
  } as unknown as PermissionBrokerRequest;
  const options: TuiOptions = {
    noColor: true,
    stderr: stream,
    stdout: stream,
    stdin: new PassThrough() as unknown as NodeJS.ReadStream,
    initialMode: "build",
    initialModel: "fixture/model-a",
    workspaceDirectory: "/private/parent/repo",
    preferences: { terminalTitle: [] },
    setTerminalTitle: (title) => {
      titles.push(title);
    },
    submitPrompt: async (_prompt, submitOptions) => {
      const decision = await submitOptions.requestPermission!(request);
      return { response: `Decision ${decision.decision}.` };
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
  try {
    await act(async () => {
      await setup.mockInput.typeText("run it");
      setup.mockInput.pressEnter();
    });
    await setup.waitFor(() => titles.at(-1) === "Orvlet · Approval needed");
    // The approval panel takes Enter to accept the highlighted decision.
    await act(async () => {
      setup.mockInput.pressEnter();
      await new Promise((resolve) => setTimeout(resolve, 150));
    });
    await setup.waitFor(() => titles.at(-1) === undefined);
    assert.ok(titles.includes("Orvlet · Approval needed"));
    assert.ok(titles.every((title) => !title?.includes("run it") && !title?.includes("parent")));
  } finally {
    await act(async () => {
      setup.renderer.destroy();
    });
  }
});
