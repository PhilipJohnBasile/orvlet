import assert from "node:assert/strict";
import test from "node:test";
import { describePermissionRequest } from "../src/lib/permissionPresentation.js";

// specs/interactive-terminals.md "Approvals": the start shows the command; each write names the
// program (from the terminal id) and the exact text or key.
test("terminal start and writes are described plainly", () => {
  const start = describePermissionRequest({ toolName: "TerminalStart", input: { command: "npm init" } });
  assert.equal(start.title.id, "permission.title.terminalStart");
  assert.deepEqual(start.targets.map((t) => t.value), ["npm init"]);

  const write = describePermissionRequest({
    toolName: "TerminalWrite",
    input: { terminal_id: "term_python3_0123456789ab", input: "import os" },
  });
  assert.equal(write.title.id, "permission.title.terminalWrite");
  assert.deepEqual(write.action.values, { program: "python3" });
  assert.deepEqual(write.targets.map((t) => [t.kind, t.value]), [["program", "python3"], ["text", "import os"]]);

  const key = describePermissionRequest({
    toolName: "TerminalWrite",
    input: { terminal_id: "not-an-id", key: "ctrl-c" },
  });
  assert.deepEqual(key.action.values, { program: "a program" });
  assert.deepEqual(key.targets.map((t) => [t.kind, t.value]), [["keys", "ctrl-c"]]);
});
