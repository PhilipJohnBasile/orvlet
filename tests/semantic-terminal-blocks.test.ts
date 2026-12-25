import test from "node:test";
import assert from "node:assert/strict";
import {
  createTerminalBlock,
  appendBlockOutput,
  finalizeTerminalBlock,
  filterTerminalBlocks,
  parseSemanticPromptBoundary,
} from "../packages/shared/src/terminalBlocks.js";

test("Terminal command blocks: creates running block and appends output", () => {
  const block = createTerminalBlock("term-1", "pnpm test", "/Users/testuser/git/Orvlet");
  assert.equal(block.sessionId, "term-1");
  assert.equal(block.command, "pnpm test");
  assert.equal(block.status, "running");
  assert.equal(block.output, "");

  const updated = appendBlockOutput(block, "PASS tests/a.test.ts\nPASS tests/b.test.ts\n");
  assert.equal(updated.lineCount, 2);
  assert.ok(updated.byteCount > 0);
  assert.ok(updated.output.includes("PASS tests/a.test.ts"));
});

test("Terminal command blocks: finalizes with exit code status", () => {
  const block = createTerminalBlock("term-1", "node script.js");
  const successBlock = finalizeTerminalBlock(block, 0);
  assert.equal(successBlock.status, "success");
  assert.equal(successBlock.exitCode, 0);
  assert.ok(successBlock.completedAt);

  const failedBlock = finalizeTerminalBlock(block, 1);
  assert.equal(failedBlock.status, "failed");
  assert.equal(failedBlock.exitCode, 1);

  const interruptedBlock = finalizeTerminalBlock(block, 130, true);
  assert.equal(interruptedBlock.status, "interrupted");
});

test("Terminal command blocks: filters blocks by status and query", () => {
  const b1 = finalizeTerminalBlock(
    appendBlockOutput(createTerminalBlock("s1", "git status"), "On branch main"),
    0,
  );
  const b2 = finalizeTerminalBlock(
    appendBlockOutput(createTerminalBlock("s1", "npm run build"), "Error: build failed"),
    1,
  );
  const b3 = createTerminalBlock("s1", "pnpm dev");

  const blocks = [b1, b2, b3];

  const failedOnly = filterTerminalBlocks(blocks, { status: "failed" });
  assert.equal(failedOnly.length, 1);
  assert.equal(failedOnly[0].command, "npm run build");

  const gitSearch = filterTerminalBlocks(blocks, { query: "git" });
  assert.equal(gitSearch.length, 1);
  assert.equal(gitSearch[0].command, "git status");

  const errorSearch = filterTerminalBlocks(blocks, { query: "build failed" });
  assert.equal(errorSearch.length, 1);
  assert.equal(errorSearch[0].command, "npm run build");
});

test("parseSemanticPromptBoundary: detects OSC 133 prompt markers", () => {
  assert.equal(parseSemanticPromptBoundary("echo hello").isPromptBoundary, false);
  assert.equal(parseSemanticPromptBoundary("\x1b]133;A\x07").isPromptBoundary, true);
  assert.equal(parseSemanticPromptBoundary("\x1b]133;C\x07").isPromptBoundary, true);
  assert.equal(parseSemanticPromptBoundary("\x1b]133;D;0\x07").isPromptBoundary, true);
});
