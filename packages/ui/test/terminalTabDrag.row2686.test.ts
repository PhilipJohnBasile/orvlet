import assert from "node:assert/strict";
import { describe, it } from "node:test";
import { appendContextBlock, buildTerminalContextBlock, readTerminalTabDragPayload, serializeTerminalTabDragPayload, TERMINAL_TAB_DRAG_MIME } from "../src/lib/terminalTabDrag.js";
import { registerTerminalOutputReader } from "../src/terminal/terminalOutputRegistry.js";

function transfer(data: Record<string, string>): DataTransfer {
  return { types: Object.keys(data), getData: (type: string) => data[type] ?? "" } as unknown as DataTransfer;
}

describe("terminal tab drag (row 2686)", () => {
  it("round-trips the payload and ignores other drags", () => {
    const payload = { sessionId: "t1", title: "zsh" };
    assert.deepEqual(readTerminalTabDragPayload(transfer({ [TERMINAL_TAB_DRAG_MIME]: serializeTerminalTabDragPayload(payload) })), payload);
    assert.equal(readTerminalTabDragPayload(transfer({ "text/plain": "x" })), null);
  });
  it("builds a fenced context block from the live terminal and keeps the session", () => {
    const line = (text: string) => ({ translateToString: () => text, isWrapped: false });
    const lines = [line("$ ls"), line("a.txt"), line("")];
    const term = { buffer: { active: { length: lines.length, getLine: (i: number) => lines[i] } } };
    const reader = registerTerminalOutputReader("t1", term as never);
    const block = buildTerminalContextBlock({ sessionId: "t1", title: "zsh" });
    assert.ok(String(block).includes("$ ls\na.txt"));
    assert.match(appendContextBlock("fix this", block!), /^fix this\n\nTerminal output/);
    reader.dispose();
    assert.equal(buildTerminalContextBlock({ sessionId: "t1", title: "zsh" }), null);
  });
});
