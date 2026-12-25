// Run with: pnpm exec tsx --test packages/shared/test/verified-fix-memory.row1544.test.ts
// Opt-in receipt-bound verified repair memory (specs/local-project-opportunities.md, row1544).
// Pure: fixture receipts only, no file, network or model access.
import assert from "node:assert/strict";
import test from "node:test";
import { repairReceiptId, type RepairReceipt, type RepairSourceObservation, type RepairStageObservation } from "../src/repair-receipts.ts";
import {
  admitVerifiedFix,
  createVerifiedFixStore,
  importVerifiedFixSnapshot,
  sha256Text,
  verifiedFixWorkspaceKey,
  type VerifiedFixEncoder,
} from "../src/verified-fix-memory.ts";

const RUN = "6f1d2c3a-4b5e-4f60-8a71-92b3c4d5e6f7";
const SESSION = "session-1";
const LOCAL = { workspacePath: "/work/app", workspaceKey: "/work/app" };
const REMOTE = { workspacePath: "/work/app", workspaceIdentity: "remote-b", workspaceKey: "remote-b" };
const ENCODER: VerifiedFixEncoder = { id: "local-encoder", version: "1", digest: "a".repeat(64) };
const DIFF = "--- a/src/sum.ts\n+++ b/src/sum.ts\n@@ -1 +1 @@\n-export const sum = (a, b) => a - b;\n+export const sum = (a, b) => a + b;\n";
const DIFF_SHA = sha256Text(DIFF);

const source = (revision: string | null = "abc123", dirty: boolean | null = false): RepairSourceObservation => ({
  observedAt: 1, revision, dirty, changes: [], changesTruncated: false, unavailable: [], sourceDigest: null,
});
const tool = { shellPath: "/bin/zsh", launchPath: "/usr/bin/node", shellDigest: null, launchDigest: null, commandToolsDigest: null,
  unavailable: "The runner observes launch paths, not executable bytes or the command's resolved tools." as const };
const failedStage = (outputTail = "FAIL sum(2,2) expected 4 got 0"): RepairStageObservation => ({
  name: "unit", command: "pnpm test:sum", status: "failed", exitCode: 1, durationMs: 120, outputTail,
  stdoutTail: null, stderrTail: null, outputTruncated: false, stdoutTruncated: null, stderrTruncated: null, tool,
});
const passedStage: RepairStageObservation = { ...failedStage(""), status: "passed", exitCode: 0, outputTail: "" };
const notRun: RepairStageObservation = { name: "unit", command: "pnpm test:sum", status: "not-run", exitCode: null, durationMs: null,
  outputTail: "", stdoutTail: null, stderrTail: null, outputTruncated: false, stdoutTruncated: null, stderrTruncated: null, tool: null };

function checked(input: {
  phase: "initial" | "after-turn";
  iteration?: number;
  stages: RepairStageObservation[];
  workspace?: typeof LOCAL | typeof REMOTE;
  revision?: string | null;
  dirty?: boolean | null;
  observedAt?: number;
}): RepairReceipt {
  const iteration = input.iteration ?? 0;
  const revision = input.revision === undefined ? "abc123" : input.revision;
  const dirty = input.dirty === undefined ? false : input.dirty;
  const observed = input.observedAt ?? 1000;
  return {
    version: 1,
    kind: "checked",
    id: repairReceiptId(SESSION, RUN, `checked:${iteration}`),
    runId: RUN,
    sessionId: SESSION,
    workspace: input.workspace ?? LOCAL,
    owner: { logEpoch: "epoch-1", branchGeneration: 0 },
    observedAt: observed,
    iteration,
    phase: input.phase,
    sourceBefore: source(revision, dirty),
    sourceAfter: source(revision, dirty),
    stages: input.stages,
  } as RepairReceipt;
}

const initial = () => checked({ phase: "initial", stages: [failedStage()] });
const verified = () => checked({ phase: "after-turn", iteration: 1, stages: [passedStage], observedAt: 2000 });

function admitDefault(overrides: Partial<Parameters<typeof admitVerifiedFix>[0]> = {}) {
  return admitVerifiedFix({ initial: initial(), verified: verified(), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER, ...overrides });
}

test("a failed initial check followed by an observed pass after an agent turn is admitted", () => {
  const result = admitDefault();
  assert.equal(result.ok, true);
  if (!result.ok) return;
  assert.equal(result.entry.workspaceKey, "/work/app");
  assert.equal(result.entry.failure.status, "failed");
  assert.equal(result.entry.failure.command, "pnpm test:sum");
  assert.equal(result.entry.diff.sha256, DIFF_SHA);
  assert.equal(result.entry.revisionBefore, "abc123");
});

test("failed, unrun, timed-out, untooled or unverified checks never enter verified recall", () => {
  const cases: Array<[string, Parameters<typeof admitVerifiedFix>[0]]> = [
    ["unrun original", { initial: checked({ phase: "initial", stages: [notRun] }), verified: verified(), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER }],
    ["timed-out original", { initial: checked({ phase: "initial", stages: [{ ...failedStage(), status: "timed-out" }] }), verified: verified(), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER }],
    ["verification still failing", { initial: initial(), verified: checked({ phase: "after-turn", iteration: 1, stages: [failedStage()] }), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER }],
    ["verification missing a tool", { initial: initial(), verified: checked({ phase: "after-turn", iteration: 1, stages: [{ ...passedStage, tool: null }] }), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER }],
    ["original failure missing a tool", { initial: checked({ phase: "initial", stages: [{ ...failedStage(), tool: null }] }), verified: verified(), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER }],
    ["verification without an agent turn", { initial: initial(), verified: checked({ phase: "initial", stages: [passedStage] }), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER }],
  ];
  for (const [name, input] of cases) assert.equal(admitVerifiedFix(input).ok, false, name);
});

test("a diff whose digest does not match the recorded bytes is refused", () => {
  const result = admitDefault({ diff: DIFF + "+tampered\n" });
  assert.deepEqual(result.ok, false);
  if (!result.ok) assert.match(result.reason, /digest/u);
});

test("an unavailable source revision is refused rather than guessed", () => {
  const result = admitVerifiedFix({
    initial: checked({ phase: "initial", stages: [failedStage()], revision: null }),
    verified: verified(), diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER,
  });
  assert.equal(result.ok, false);
});

test("recall returns references that require re-verification and normal patch approval", () => {
  const store = createVerifiedFixStore();
  const admitted = admitDefault();
  assert.equal(admitted.ok, true);
  if (!admitted.ok) return;
  assert.deepEqual(store.add(admitted.entry), { added: true });
  const recall = store.recall({
    workspaceKey: "/work/app", encoder: ENCODER, currentRevision: "abc123",
    failure: { stage: "unit", command: "pnpm test:sum", outputTail: "FAIL sum(2,2) expected 4 got 0" },
  });
  assert.equal(recall.references.length, 1);
  assert.equal(recall.references[0]?.requiresReverification, true);
  assert.equal(recall.references[0]?.applyPolicy, "normal-patch-approval");
});

test("stale or replaced encoder, changed project, low similarity and other workspaces are refused", () => {
  const store = createVerifiedFixStore();
  const admitted = admitDefault();
  if (!admitted.ok) throw new Error(admitted.reason);
  store.add(admitted.entry);
  const probe = { stage: "unit", command: "pnpm test:sum", outputTail: "FAIL sum(2,2) expected 4 got 0" };
  const base = { workspaceKey: "/work/app", encoder: ENCODER, currentRevision: "abc123", failure: probe };

  const staleEncoder = store.recall({ ...base, encoder: { ...ENCODER, digest: "b".repeat(64) } });
  assert.equal(staleEncoder.references.length, 0);
  assert.equal(staleEncoder.refused.staleEncoder, 1);

  const changedProject = store.recall({ ...base, currentRevision: "def456" });
  assert.equal(changedProject.references.length, 0);
  assert.equal(changedProject.refused.changedRevision, 1);

  const lowSimilarity = store.recall({ ...base, failure: { stage: "lint", command: "pnpm lint", outputTail: "no tests ran, unrelated formatter notice" } });
  assert.equal(lowSimilarity.references.length, 0);
  assert.equal(lowSimilarity.refused.lowSimilarity, 1);

  const otherWorkspace = store.recall({ ...base, workspaceKey: "remote-b" });
  assert.equal(otherWorkspace.references.length, 0);
  assert.equal(otherWorkspace.refused.otherWorkspace, 1);
});

test("the same workspace path under a remote identity is a separate workspace", () => {
  assert.equal(verifiedFixWorkspaceKey(LOCAL), "/work/app");
  assert.equal(verifiedFixWorkspaceKey(REMOTE), "remote-b");
  const remote = admitVerifiedFix({
    initial: checked({ phase: "initial", stages: [failedStage()], workspace: REMOTE }),
    verified: checked({ phase: "after-turn", iteration: 1, stages: [passedStage], workspace: REMOTE, observedAt: 2000 }),
    diff: DIFF, diffSha256: DIFF_SHA, encoder: ENCODER,
  });
  assert.equal(remote.ok, true);
  if (!remote.ok) return;
  const store = createVerifiedFixStore([remote.entry]);
  const localRecall = store.recall({ workspaceKey: "/work/app", encoder: ENCODER, currentRevision: "abc123",
    failure: { stage: "unit", command: "pnpm test:sum", outputTail: "FAIL sum(2,2) expected 4 got 0" } });
  assert.equal(localRecall.references.length, 0);
});

test("restart keeps admitted fixes; a newer snapshot is refused and older admissions never replace newer ones", () => {
  const admitted = admitDefault();
  if (!admitted.ok) throw new Error(admitted.reason);
  const first = createVerifiedFixStore([admitted.entry]);
  const persisted = JSON.parse(JSON.stringify(first.exportSnapshot()));

  const restarted = createVerifiedFixStore();
  const imported = importVerifiedFixSnapshot(restarted, persisted);
  assert.equal(imported.imported, 1);
  assert.equal(restarted.entries.length, 1);

  const newer = importVerifiedFixSnapshot(restarted, { schemaVersion: 2, entries: [] });
  assert.equal(newer.imported, 0);
  assert.equal(newer.refused.length, 1);

  const older = { ...admitted.entry, admittedAt: admitted.entry.admittedAt - 1, verifiedAt: 1 };
  const downgrade = importVerifiedFixSnapshot(restarted, { schemaVersion: 1, entries: [older] });
  assert.equal(downgrade.imported, 0);
  assert.equal(restarted.entries[0]?.admittedAt, admitted.entry.admittedAt);
});

test("deleting an entry or a workspace removes it from recall", () => {
  const admitted = admitDefault();
  if (!admitted.ok) throw new Error(admitted.reason);
  const store = createVerifiedFixStore([admitted.entry]);
  const base = { workspaceKey: "/work/app", encoder: ENCODER, currentRevision: "abc123",
    failure: { stage: "unit", command: "pnpm test:sum", outputTail: "FAIL sum(2,2) expected 4 got 0" } };
  assert.equal(store.remove(admitted.entry.id), true);
  assert.equal(store.recall(base).references.length, 0);

  const again = createVerifiedFixStore([admitted.entry]);
  assert.equal(again.removeWorkspace("/work/app"), 1);
  assert.equal(again.entries.length, 0);
});
