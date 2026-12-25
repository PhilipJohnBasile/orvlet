// specs/task-loops.md "Commands": loop commands need an existing task. In a new-task draft a typed
// /loop, /heartbeat, /ralph or /repair is refused with a toast and never sent to the model. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/taskLoopDraftCommands.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { useTaskLoopCommands, type TaskLoopCommandsInput } from "../src/task-loops/useTaskLoopCommands.js";

type Handle = ReturnType<typeof useTaskLoopCommands>;

async function renderCommands(overrides: Partial<TaskLoopCommandsInput> = {}): Promise<Handle> {
  let handle: Handle | null = null;
  function Harness() {
    handle = useTaskLoopCommands({
      sessionId: null,
      workspacePath: "/tmp/project",
      cliSlashCommandNames: new Set(),
      temporary: false,
      activeWork: false,
      ...overrides,
    });
    return null;
  }
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(<Harness />));
  assert.ok(handle, "hook rendered");
  return handle;
}

function toastText(): string {
  return testDom.window.document.querySelector("#orvlet-toast-host")?.textContent ?? "";
}

test("a loop command typed in a draft is blocked with a toast instead of falling through to a send", async () => {
  const commands = await renderCommands();
  assert.deepEqual(commands.appCommands, [], "the / menu does not list loop commands in a draft");
  let result: ReturnType<Handle["handleCommandText"]> = null;
  await act(async () => {
    result = commands.handleCommandText('/repair --check "sh check.sh" --times 1 history only', 0);
  });
  assert.equal(result, "blocked");
  assert.match(toastText(), /Start the task first, then use \/repair\./u);
  for (const text of ["/loop 5m check the build", "/heartbeat", '/ralph --check "npm test" fix it']) {
    await act(async () => {
      result = commands.handleCommandText(text, 0);
    });
    assert.equal(result, "blocked", text);
  }
  // Invalid syntax and attachments are still blocked in a draft (no task is created).
  await act(async () => {
    result = commands.handleCommandText("/repair", 1);
  });
  assert.equal(result, "blocked");
});

test("ordinary text and same-named CLI commands are left to the composer", async () => {
  const commands = await renderCommands({ cliSlashCommandNames: new Set(["repair"]) });
  assert.equal(commands.handleCommandText("please repair the build", 0), null);
  assert.equal(commands.handleCommandText('/repair --check "npm test" fix', 0), null);
  assert.equal(commands.handleCommandText("/unrelated", 0), null);
});

test("a temporary draft names the temporary-chat restriction", async () => {
  const commands = await renderCommands({ temporary: true });
  let result: ReturnType<Handle["handleCommandText"]> = null;
  await act(async () => {
    result = commands.handleCommandText("/loop 5m check", 0);
  });
  assert.equal(result, "blocked");
  assert.match(toastText(), /Loops are not available in temporary chats\./u);
});
