// Run with: pnpm exec tsx --test tests/handoff-workspace-drift-row1698.test.ts
// specs/session-continuation-commands.md (row 1698): workspace and symbol drift in handoff briefs.
import assert from "node:assert/strict";
import test from "node:test";

import {
  computeHandoffWorkspaceDrift,
  createHandoffWorkspaceMarker,
  extractWorkspaceSymbols,
  parseHandoffWorkspaceMarker,
} from "../packages/shared/src/handoff-workspace-drift.ts";
import {
  buildContinuationFirstMessage,
  evaluateHandoffFirstMessageDrift,
} from "../packages/shared/src/task-continuation.ts";

const HEAD_1 = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const HEAD_2 = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

test("row 1698: extracts symbols across TypeScript, Python and Swift and embeds/parses marker in handoff message", () => {
  const tsSymbols = extractWorkspaceSymbols(
    "export async function computeScore(x: number): Promise<number> {\n  return x;\n}\nexport interface ScoreConfig { weight: number }\n",
  );
  assert.deepEqual(
    tsSymbols.map((s) => `${s.kind}:${s.name}`),
    ["function:computeScore", "interface:ScoreConfig"],
  );

  const marker = createHandoffWorkspaceMarker({
    headSha: HEAD_1,
    branch: "main",
    dirty: false,
    fileContents: {
      "src/score.ts": "export function computeScore(x: number): number { return x; }\n",
      "src/worker.py": "def run_worker(batch_size: int) -> bool:\n    return True\n",
    },
  });
  const message = buildContinuationFirstMessage("handoff", {
    title: "Scoring refactor",
    summary: "## Goal\nFinish the scoring refactor.",
    workspaceMarker: marker,
  });
  const parsed = parseHandoffWorkspaceMarker(message);
  assert.deepEqual(parsed, marker);

  const unchanged = evaluateHandoffFirstMessageDrift(message, marker);
  assert.equal(unchanged.status, "unchanged");
  assert.equal(unchanged.changedFiles.length, 0);
  assert.equal(unchanged.symbolDiffs.length, 0);
});

test("row 1698: reports changed files, symbol signature diffs and head/branch/dirty drift on resume", () => {
  const before = createHandoffWorkspaceMarker({
    headSha: HEAD_1,
    branch: "main",
    dirty: false,
    fileContents: {
      "src/score.ts":
        "export function computeScore(x: number): number { return x; }\nexport function oldHelper(): void {}\n",
    },
  });
  const after = createHandoffWorkspaceMarker({
    headSha: HEAD_2,
    branch: "feat/score-v2",
    dirty: true,
    fileContents: {
      "src/score.ts":
        "export function computeScore(x: number, scale: number): number { return x * scale; }\nexport function newHelper(): void {}\n",
      "src/extra.ts": "export const VERSION = 2;\n",
    },
  });
  const report = computeHandoffWorkspaceDrift(before, after);
  assert.equal(report.status, "changed");
  assert.equal(report.headChanged, true);
  assert.equal(report.branchChanged, true);
  assert.equal(report.dirtyChanged, true);
  assert.deepEqual(
    report.changedFiles.map((f) => `${f.path}:${f.change}`),
    ["src/extra.ts:added", "src/score.ts:modified"],
  );
  assert.deepEqual(
    report.symbolDiffs.map((s) => `${s.path}:${s.name}:${s.change}`),
    [
      "src/extra.ts:VERSION:added",
      "src/score.ts:computeScore:modified",
      "src/score.ts:newHelper:added",
      "src/score.ts:oldHelper:removed",
    ],
  );
  assert.match(report.summary, /Workspace drift: changed/);
});

test("row 1698: fails closed as 'unknown' when marker or workspace head is absent", () => {
  const marker = createHandoffWorkspaceMarker({
    headSha: HEAD_1,
    branch: "main",
    dirty: false,
    fileContents: {},
  });
  const plainMessage = buildContinuationFirstMessage("handoff", {
    title: "No marker",
    summary: "## Goal\nContinue.",
  });
  const missingRecorded = evaluateHandoffFirstMessageDrift(plainMessage, marker);
  assert.equal(missingRecorded.status, "unknown");
  assert.match(missingRecorded.summary, /unknown/);

  const missingCurrent = computeHandoffWorkspaceDrift(marker, null);
  assert.equal(missingCurrent.status, "unknown");

  const unknownHead = computeHandoffWorkspaceDrift(
    createHandoffWorkspaceMarker({ headSha: null, branch: "main", dirty: false }),
    marker,
  );
  assert.equal(unknownHead.status, "unknown");
});
