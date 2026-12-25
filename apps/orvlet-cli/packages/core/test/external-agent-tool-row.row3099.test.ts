// Row 3099: an ACP client terminal asks for approval with `{ command, args }`; the approval row must
// show the whole command line, not only the executable, so the user approves exactly what will run.
import assert from "node:assert/strict";
import test from "node:test";
import { describeExternalAgentToolRow } from "../src/runtime/methods/external-agent-tool-mapping.js";
import type { ExternalAgentToolCallState } from "@orvlet/contracts";

const terminal = (rawInput: Record<string, unknown>): ExternalAgentToolCallState => ({
  id: "terminal-1",
  title: "echo hello-from-orvlet",
  kind: "execute",
  status: "pending",
  content: [],
  locations: [],
  rawInput,
});

test("row 3099: a client terminal approval shows the command with its arguments", () => {
  const row = describeExternalAgentToolRow(terminal({ command: "echo", args: ["hello-from-orvlet"], cwd: "/work/app" }));
  assert.equal(row.toolName, "Bash");
  assert.equal(row.input.command, "echo hello-from-orvlet");
});

test("row 3099: argv and arguments spellings are combined too, and a bare command still works", () => {
  assert.equal(
    describeExternalAgentToolRow(terminal({ command: "git", argv: ["status", "--short"] })).input.command,
    "git status --short",
  );
  assert.equal(describeExternalAgentToolRow(terminal({ command: "ls" })).input.command, "ls");
});
