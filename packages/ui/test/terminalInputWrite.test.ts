// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/terminalInputWrite.test.ts
// specs/agent-launchers.md (Launch, "Input after the program exits"): input sent to a terminal whose
// program ended (row 470's real-app run: an agent launched from Settings exits, xterm still replies)
// is dropped without an unhandled rejection.
import assert from "node:assert/strict";
import test from "node:test";
import { isEndedTerminalWriteError, sendTerminalInput } from "../src/terminal/terminalInputWrite.js";

test("a write refused because the terminal ended is dropped without an unhandled rejection", async () => {
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);
  try {
    const sent: string[] = [];
    sendTerminalInput(async ({ id, data }) => {
      sent.push(`${id}:${data}`);
      throw new Error(`Terminal not found: ${id}`);
    }, "0", "\u001b[I");
    sendTerminalInput(() => {
      throw new Error("Terminal not found: 2");
    }, "2", "x");
    await new Promise((resolve) => setTimeout(resolve, 20));
    assert.deepEqual(sent, ["0:\u001b[I"]);
    assert.deepEqual(unhandled, []);
  } finally {
    process.off("unhandledRejection", onUnhandled);
  }
});

test("only the Host's ended-terminal refusal is treated as ended", () => {
  assert.equal(isEndedTerminalWriteError(new Error("Terminal not found: 7")), true);
  assert.equal(isEndedTerminalWriteError(new Error("Connection lost")), false);
  assert.equal(isEndedTerminalWriteError(undefined), false);
});

test("a successful write is passed through once", async () => {
  const sent: string[] = [];
  sendTerminalInput(async ({ data }) => void sent.push(data), "1", "ls\r");
  await Promise.resolve();
  assert.deepEqual(sent, ["ls\r"]);
});
