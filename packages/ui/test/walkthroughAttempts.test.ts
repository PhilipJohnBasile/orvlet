// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/walkthroughAttempts.test.ts
// specs/task-walkthrough.md (text, Markdown export) and specs/attempts.md (labels, cost, cleanup).
import assert from "node:assert/strict";
import test from "node:test";
import type { AttemptSetSnapshot, TaskWalkthrough } from "@orvlet/shared";
import {
  attemptCostText,
  attemptModelLabel,
  attemptRankLine,
  attemptsInRankOrder,
  attemptsToClean,
  boostChecksHeadline,
  attemptSetSummary,
  describeAttemptCleanup,
} from "../src/attempts/attemptsModel.js";
import { attemptModelOptions } from "../src/attempts/RunAttemptsDialog.js";
import {
  checkChips,
  codeMapUseLines,
  commandStatusText,
  walkthroughFileName,
  walkthroughSummary,
  walkthroughToMarkdown,
} from "../src/walkthrough/walkthroughText.js";

const WALKTHROUGH: TaskWalkthrough = {
  version: 1,
  taskId: "t",
  scope: "last-turn",
  inProgress: false,
  generatedAt: 0,
  turnCount: 1,
  changes: { fileCount: 1, added: 3, removed: 1, files: [{ path: "/Users/me/repo/src/a.ts", added: 3, removed: 1, writeCount: 1, lastTurnIndex: 1 }] },
  commands: [
    { index: 1, command: "npm test", status: "failed", exitCode: 1, tags: ["test"], outcome: "failed" },
    { index: 3, command: "echo ```x``` && npm test", status: "passed", exitCode: 0, tags: ["test"], outcome: "passed" },
  ],
  checks: [
    { tag: "test", runs: 2, passed: 1, failed: 1, unknown: 0, last: "passed" },
    { tag: "lint", runs: 0, passed: 0, failed: 0, unknown: 0, last: "not-run" },
    { tag: "typecheck", runs: 0, passed: 0, failed: 0, unknown: 0, last: "not-run" },
    { tag: "build", runs: 0, passed: 0, failed: 0, unknown: 1, last: "unknown" },
  ],
  claims: [
    { tag: "test", sentence: "All tests pass.", verdict: "verified", commandIndex: 3 },
    { tag: "lint", sentence: "Lint | is clean.", verdict: "no-evidence" },
  ],
  screenshots: [],
  toolCallCount: 3,
  failedToolCallCount: 1,
};

test("walkthrough summary, chips and command status are words", () => {
  assert.equal(walkthroughSummary(WALKTHROUGH), "1 file changed · 2 commands · 1 claim to review");
  assert.deepEqual(checkChips(WALKTHROUGH), [
    { key: "test", text: "Tests passed", failed: false },
    { key: "build", text: "Build result unknown", failed: false },
  ]);
  assert.equal(commandStatusText({ status: "passed", exitCode: 0, piped: true, outcome: "failed" }), "pipe exit 0, output shows failures");
  assert.equal(commandStatusText({ status: "failed", exitCode: 2 }), "exit 2");
  assert.equal(commandStatusText({ status: "failed" }), "failed");
  assert.equal(commandStatusText({ status: "background" }), "in background");
});

test("Markdown export: relative paths, fenced commands, verdicts, escaped table cells", () => {
  const markdown = walkthroughToMarkdown(WALKTHROUGH, {
    title: "Fix add",
    workspacePath: "/Users/me/repo",
    exportedAt: new Date("2026-09-25T00:00:00.000Z"),
  });
  assert.match(markdown, /^# Walkthrough: Fix add$/mu);
  assert.match(markdown, /\| src\/a\.ts \| \+3 \| −1 \|/u);
  assert.match(markdown, /1\. exit 1 · Tests\n\n```sh\nnpm test\n```/u);
  assert.match(markdown, /````sh\necho ```x``` && npm test\n````/u);
  assert.match(markdown, /\*\*No evidence\*\* \(Lint\): Lint \\\| is clean\./u);
  assert.match(markdown, /Tests: passed \(last of 2 runs\)/u);
  assert.equal(walkthroughFileName("Fix: add()", new Date("2026-09-25T00:00:00Z")), "Fix-add-walkthrough-2026-09-25.md");
});

const SET: AttemptSetSnapshot = {
  version: 1,
  setId: "11111111-2222-4333-8444-555555555555",
  title: "Fix add",
  prompt: "Fix add",
  workspacePath: "/repo",
  projectKey: "/repo",
  status: "applied",
  createdAt: 1,
  updatedAt: 2,
  attempts: [
    { attemptId: "1", index: 1, status: "applied", worktreePath: "/w/1", branch: "orvlet/fix-add-1" },
    { attemptId: "2", index: 2, status: "completed", worktreePath: "/w/2", branch: "orvlet/fix-add-2", modelSelection: { providerId: "ollama", modelId: "qwen3:8b" }, agentProfile: "reviewer" },
    { attemptId: "3", index: 3, status: "running", worktreePath: "/w/3", branch: "orvlet/fix-add-3" },
    { attemptId: "4", index: 4, status: "failed", error: "no worktree" },
  ],
  applied: { attemptId: "1", status: "applied", conflictedPaths: [], appliedAt: 2 },
};

test("attempt labels, cost and cleanup selection", () => {
  assert.equal(attemptModelLabel(SET.attempts[0]!), "Current model");
  assert.match(attemptModelLabel(SET.attempts[1]!), / · Reviewer$/u);
  assert.equal(attemptCostText(undefined), "—");
  assert.equal(attemptCostText({ totalTokens: 1, inputTokens: 1, outputTokens: 0, unpricedTokens: 1 }), "—");
  assert.equal(attemptCostText({ totalTokens: 1, inputTokens: 1, outputTokens: 0, costUsd: 0.0123, unpricedTokens: 5 }), "≥ $0.0123");
  assert.deepEqual(attemptsToClean(SET).map((attempt) => attempt.attemptId), ["2", "3"]);
  const text = describeAttemptCleanup(attemptsToClean(SET));
  assert.match(text, /deletes 2 worktree folders/u);
  assert.match(text, /Attempt 3 \(orvlet\/fix-add-3\), still running, is stopped/u);
  assert.equal(attemptSetSummary(SET), "1 applied, 1 finished, 1 running, 1 failed");
});

test("model options list enabled models by provider", () => {
  const options = attemptModelOptions({
    revision: 1,
    providers: [
      {
        providerId: "ollama",
        providerName: "Ollama",
        config: {} as never,
        models: [
          { modelId: "qwen3:8b", config: { enabled: true } as never },
          { modelId: "off", config: { enabled: false } as never },
        ],
      },
    ],
  } as never);
  assert.deepEqual(options.map((option) => option.selection), [{ providerId: "ollama", modelId: "qwen3:8b" }]);
  assert.match(options[0]!.label, /^Ollama · /u);
});

test("row 1710: rank lines, rank order and the not-judged headline", () => {
  const ranking = [
    { attemptId: "2", index: 2, rank: 1, verdict: "passed" as const, changedLines: 2, changedFiles: 1, reason: "All 1 check passed." },
    { attemptId: "1", index: 1, rank: 2, verdict: "unjudged" as const, reason: "A check's toolchain is missing, so it could not judge this attempt." },
  ];
  assert.equal(attemptRankLine(ranking[0]!), "#1 · Checks passed · 2 lines in 1 file");
  assert.equal(attemptRankLine(ranking[1]!), "#2 · Not judged");
  assert.deepEqual(attemptsInRankOrder([{ attemptId: "1", index: 1 }, { attemptId: "2", index: 2 }], ranking).map((item) => item.index), [2, 1]);
  assert.deepEqual(attemptsInRankOrder([{ attemptId: "1", index: 1 }, { attemptId: "2", index: 2 }], undefined).map((item) => item.index), [1, 2]);
  assert.equal(
    boostChecksHeadline({ checkStatus: "done", checks: [{ label: "t", command: "t", status: "passed" }, { label: "l", command: "l", status: "unjudged" }] }),
    "1 of 2 checks passed, 1 not judged (toolchain missing)",
  );
});

test("row 1713: code map packet lines and Markdown", () => {
  const use = {
    packets: 2, packetTokens: 3065, unusedExcerptTokens: 400,
    files: { offered: 6, used: 2, unused: 4, usedPaths: ["src/a.ts", "src/b.ts"], unusedPaths: ["src/c.ts", "src/d.ts", "src/e.ts", "src/f.ts"] },
    symbols: { offered: 12, used: 3, unused: 9, unusedIds: [] },
    outsidePacketFiles: 1, unreadablePackets: 0,
  };
  assert.deepEqual(codeMapUseLines(use), [
    "2 packets, 3,065 tokens",
    "Files: 6 offered, 2 used, 4 unused",
    "Symbols: 12 offered, 3 used, 9 unused",
    "About 400 tokens of excerpts were not used",
    "1 other file was read or edited after a packet",
  ]);
  const markdown = walkthroughToMarkdown({ ...WALKTHROUGH, codeMapUse: use }, { title: "T", workspacePath: "/Users/me/repo", exportedAt: new Date(0) });
  assert.match(markdown, /## Code map packets\n\n- 2 packets, 3,065 tokens/u);
  assert.match(markdown, /- Not used: src\/c\.ts/u);
});
