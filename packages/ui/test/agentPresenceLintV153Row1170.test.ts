// Run from packages/ui with: pnpm exec tsx --test test/agentPresenceLintV153Row1170.test.ts
// Workspace-lint tool calls are file-level presence; no source line is inferred.
import assert from "node:assert/strict";
import test from "node:test";
import type { ToolCallRow } from "@orvlet/shared/orvlet-protocol-v4";
import {
  agentPresenceText,
  deriveAgentFileFocus,
  toolCallFocus,
} from "../src/file-editor/agentPresence.js";

const ROOT = "/Users/me/project";
const FILE = `${ROOT}/src/api.ts`;
const NOW = 1_000_000;
let sequence = 0;

function bash(
  command: string,
  status: ToolCallRow["status"] = "running",
  endedAt?: number,
): ToolCallRow {
  sequence += 1;
  return {
    rowId: sequence,
    turnId: "turn-1",
    createdAt: NOW - 1_000,
    createdAtSeq: sequence,
    kind: "toolCall",
    toolCallId: `bash-${sequence}`,
    toolName: "Bash",
    status,
    inputText: JSON.stringify({ command }),
    input: { command },
    startedAt: NOW - 1_000,
    ...(endedAt === undefined ? {} : { endedAt }),
  } as ToolCallRow;
}

test("file-targeted workspace lint commands produce file-level lint presence", () => {
  for (const command of [
    "pnpm lint -- src/api.ts",
    "pnpm run lint -- /Users/me/project/src/api.ts",
  ]) {
    const row = bash(command);
    assert.deepEqual(toolCallFocus(row, FILE, ROOT), { action: "linting" }, command);
    assert.deepEqual(deriveAgentFileFocus([row], FILE, ROOT, NOW), {
      action: "linting",
      toolCallId: row.toolCallId,
      active: true,
    });
    assert.equal(
      agentPresenceText({ label: "Explore subagent", action: "linting", active: true }, NOW),
      "Explore subagent · linting",
    );
  }
});

test("workspace lint presence follows the current-turn active and 20-second recent window", () => {
  const recent = bash("pnpm lint -- src/api.ts", "success", NOW - 5_000);
  assert.deepEqual(deriveAgentFileFocus([recent], FILE, ROOT, NOW), {
    action: "linting",
    toolCallId: recent.toolCallId,
    active: false,
    endedAt: NOW - 5_000,
  });

  const expired = bash("pnpm lint -- src/api.ts", "success", NOW - 21_000);
  assert.equal(deriveAgentFileFocus([expired], FILE, ROOT, NOW), null);

  const currentTurnOnly = bash("pnpm lint -- src/api.ts");
  const header = {
    rowId: 0,
    turnId: "turn-0",
    createdAt: NOW - 60_000,
    createdAtSeq: 0,
    kind: "turnHeader",
  } as const;
  assert.equal(deriveAgentFileFocus([currentTurnOnly, header], FILE, ROOT, NOW), null);
});

test("workspace-wide, unmatched, ordinary, and ambiguous shell calls do not create presence", () => {
  for (const command of [
    "pnpm lint",
    "pnpm run lint",
    "pnpm lint -- src/other.ts",
    "pnpm lint -- src",
    "pnpm lint -- src/api.ts && pnpm test",
    "pnpm test",
    "pnpm run typecheck",
    "pnpm lint -- packages/ui/src/file-editor/agentPresence.ts",
    "echo 'pnpm lint'",
    "cd packages/ui && pnpm lint",
  ]) {
    assert.equal(toolCallFocus(bash(command), FILE, ROOT), null, command);
  }
  for (const status of ["inputStreaming", "pendingApproval"] as const) {
    assert.equal(
      toolCallFocus(bash("pnpm lint -- src/api.ts", status), FILE, ROOT),
      null,
      `${status} is not an executed lint call`,
    );
  }
});
