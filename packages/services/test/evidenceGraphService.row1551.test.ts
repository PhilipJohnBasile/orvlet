// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

// Row 1551 (specs/evidence-graph.md): the Local Host evidence service reads the receipt owner, the
// Git observation and the memory folder listing through its sources, matches project memory by
// workspace key only, and refuses remote identities. Read-only: the sources expose no writes.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { repairReceiptId, repairReceiptSchema, type RepairReceipt } from "@orvlet/shared";
import { createEvidenceGraphService, projectMemoryKeySuffix, type EvidenceGraphSources } from "../src/evidence-graph/evidenceGraphService.js";
import { createGitService } from "../src/git/gitService.js";
import { createTaskLoopReceiptPort } from "../src/taskLoops/taskLoopReceipts.js";

const RUN = "00000000-0000-4000-8000-000000000009";
const owner = { logEpoch: "e", branchGeneration: 0 };

function receipts(workspacePath: string, revision: string): RepairReceipt[] {
  const workspace = { workspacePath, workspaceKey: workspacePath };
  const clean = { observedAt: 10, revision, dirty: false, changes: [], changesTruncated: false, unavailable: ["Git observations do not fingerprint the complete source tree or dirty file bytes."], sourceDigest: null };
  return [
    repairReceiptSchema.parse({ version: 1, kind: "started", id: repairReceiptId("task-9", RUN, "started"), runId: RUN, sessionId: "task-9", workspace, owner, observedAt: 1, iteration: 0, prompt: "p", maxIterations: 2, check: { command: "true", timeoutMs: 10000, stages: [{ name: "check", command: "true" }] } }),
    repairReceiptSchema.parse({
      version: 1, kind: "checked", id: repairReceiptId("task-9", RUN, "checked:0"), runId: RUN, sessionId: "task-9", workspace, owner, observedAt: 20, iteration: 0, phase: "initial",
      sourceBefore: clean, sourceAfter: clean,
      stages: [{ name: "check", command: "true", status: "passed", exitCode: 0, durationMs: 3, outputTail: "", stdoutTail: "", stderrTail: "", outputTruncated: false, stdoutTruncated: false, stderrTruncated: false, tool: null }],
    }),
  ];
}

test("evidence comes from the receipt owner, a real Git observation and the matching memory folder only", async (t) => {
  const repo = await realpath(await mkdtemp(join(tmpdir(), "orvlet-evidence-")));
  t.after(() => rm(repo, { recursive: true, force: true }));
  const git = (...args: string[]) => execFileSync("git", ["-c", "user.name=T", "-c", "user.email=t@example.com", "-c", "commit.gpgsign=false", ...args], { cwd: repo, encoding: "utf8" }).trim();
  git("init", "-q");
  await writeFile(join(repo, "a.txt"), "one\n");
  git("add", "a.txt");
  git("commit", "-q", "-m", "one");
  const head = git("rev-parse", "HEAD");
  const port = createTaskLoopReceiptPort({ agent: {} as never, git: createGitService() });
  const suffix = projectMemoryKeySuffix({ workspacePath: repo }, (path) => resolve(path));
  const reads: string[] = [];
  const sources: EvidenceGraphSources = {
    receipts: async (request) => {
      reads.push(`receipts:${request.taskId}`);
      return { receipts: receipts(repo, head), hasMore: false };
    },
    observeSource: (request) => port.observeSource(request),
    listProjectMemories: async () => [
      { id: `repo-${suffix}`, files: [{ name: "MEMORY.md", kind: "index", updatedAt: 5 }, { name: "auth-decision.md", kind: "item", updatedAt: 6 }] },
      // Same folder name, other workspace key (another identity): never merged.
      { id: `repo-${createHash("sha256").update("ssh://other/repo").digest("hex").slice(0, 16)}`, files: [{ name: "foreign.md", kind: "item", updatedAt: 7 }] },
    ],
  };
  const service = createEvidenceGraphService(sources, { resolvePath: (path) => resolve(path) });

  const clean = await service.getTaskEvidence({ taskId: "task-9", workspacePath: repo });
  assert.deepEqual(reads, ["receipts:task-9"]);
  assert.equal(clean.currentRevision, head);
  assert.equal(clean.dirty, false);
  assert.equal(clean.readiness.ready, true, JSON.stringify(clean.readiness.blockers));
  assert.deepEqual(clean.nodes.filter((node) => node.authority === "model_assertion").map((node) => node.id), ["memory:auth-decision.md"]);

  // An uncommitted change: the same receipt no longer makes the task ready.
  await writeFile(join(repo, "a.txt"), "two\n");
  const dirty = await service.getTaskEvidence({ taskId: "task-9", workspacePath: repo });
  assert.equal(dirty.dirty, true);
  assert.equal(dirty.readiness.ready, false);
  assert.ok(dirty.readiness.blockers.some((blocker) => blocker.code === "unresolved_blocker"));

  // A new commit: the receipt is for the previous revision.
  git("commit", "-q", "-am", "two");
  const moved = await service.getTaskEvidence({ taskId: "task-9", workspacePath: repo });
  assert.notEqual(moved.currentRevision, head);
  assert.deepEqual(moved.readiness.blockers.map((blocker) => blocker.code), ["stale_receipt"]);
});

test("remote identities are refused and a memory listing failure does not hide receipts", async () => {
  const service = createEvidenceGraphService(
    {
      receipts: async () => ({ receipts: [], hasMore: true }),
      observeSource: async () => ({ observedAt: 1, revision: null, dirty: null, changes: [], changesTruncated: false, unavailable: ["The Git observation service is unavailable."], sourceDigest: null }),
      listProjectMemories: async () => {
        throw new Error("memory root is a link");
      },
    },
    { resolvePath: (path) => path },
  );
  await assert.rejects(service.getTaskEvidence({ taskId: "t", workspacePath: "/same", workspaceIdentity: "remote:alpha:/same" }), /owns the workspace/u);
  const local = await service.getTaskEvidence({ taskId: "t", workspacePath: "/same" });
  assert.equal(local.readiness.ready, false);
  assert.ok(local.unavailable.some((line) => line.includes("older ones exist")));
});
