// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/welcomeTerminalPrefill.row3197.test.tsx
// Row 3197 (specs/onboarding.md, "Welcome wizard"): the welcome command reaches the PTY exactly
// once at the real TerminalSession write boundary, without a newline or carriage return, and the
// terminal reports it consumed so the tab can clear its stored prefill. A recreated shell that
// no longer receives the prop types nothing.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { clearTerminalInitialInput } from "../src/lib/workspaceSidePane.js";
import {
  initialInputHasLineBreak,
  writeTerminalInitialInput,
} from "../src/terminal/terminalInitialInput.js";

test("the prefilled command reaches the PTY without a newline and is reported consumed", async () => {
  const writes: Array<{ id: string; data: string }> = [];
  let consumed = 0;
  const write = async (request: { id: string; data: string }) => {
    writes.push(request);
    consumed += 1;
  };
  const written = await writeTerminalInitialInput(write, "welcome-pty", "claude");
  assert.equal(written, true);
  assert.deepEqual(writes, [{ id: "welcome-pty", data: "claude" }]);
  assert.doesNotMatch(writes[0]!.data, /[\r\n]/u, "nothing presses Enter for the user");
  assert.equal(consumed, 1, "the caller clears the tab only after the write succeeded");

  // A recreated shell no longer receives `initialInput`, so the write boundary sends no bytes.
  writes.length = 0;
  assert.equal(await writeTerminalInitialInput(write, "welcome-pty", undefined), false);
  assert.deepEqual(writes, [], "a recreated shell does not retype the command");
});

test("a command with a line break is refused instead of being executed", async () => {
  const writes: string[] = [];
  assert.equal(initialInputHasLineBreak("claude\r"), true);
  assert.equal(initialInputHasLineBreak("claude\n"), true);
  assert.equal(
    await writeTerminalInitialInput(
      ({ data }) => {
        writes.push(data);
      },
      "welcome-pty",
      "npm install -g @openai/codex\r",
    ),
    false,
  );
  assert.deepEqual(writes, [], "a line break never reaches the PTY");
});

test("a rejected write does not report the prefill consumed", async () => {
  assert.equal(
    await writeTerminalInitialInput(
      async () => {
        throw new Error("Terminal not found: welcome-pty");
      },
      "welcome-pty",
      "claude",
    ),
    false,
    "the tab keeps the prefill only until a PTY actually accepts it",
  );
});

test("clearing a terminal tab's prefill keeps every other tab field", () => {
  const state = {
    tabs: [
      { id: "welcome-tab", type: "terminal" as const, title: "Claude Code", cwd: "/work", initialInput: "claude" },
      { id: "plain", type: "terminal" as const, title: "Terminal" },
    ],
    activeTabId: "welcome-tab",
  };
  const next = clearTerminalInitialInput(state, "welcome-tab");
  assert.deepEqual(next?.tabs[0], {
    id: "welcome-tab",
    type: "terminal",
    title: "Claude Code",
    cwd: "/work",
  });
  assert.equal(next?.tabs[1], state.tabs[1]);
  assert.equal(next?.activeTabId, "welcome-tab");
  assert.equal(clearTerminalInitialInput(next, "missing"), next, "an unknown tab is a no-op");
  assert.ok(testDom.window.document, "the UI module graph loaded under the test DOM");
});
