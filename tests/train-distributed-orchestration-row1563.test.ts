// Row 1563: distributed gradient training orchestration with real MLX ranks over stdio.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { distributedTrainingPlanSchema, type DistributedTrainingPlan } from "../packages/shared/src/train-and-export/index.ts";
import { runDistributedTraining, type DistributedTrainingResult } from "../packages/desktop/src/main/training/distributedTrainingV153Row1563.ts";
import { createRankLauncher } from "../packages/desktop/src/main/training/distributedRankLauncherV153Row1563.ts";

const WORKER = resolve(import.meta.dirname, "../packages/desktop/native/train-worker/orvlet_distributed_rank_row1563.py");
const SEED = 7;
const LR = 0.2;

function findPython(): string | undefined {
  for (const candidate of [process.env.ORVLET_TEST_PYTHON, "/opt/homebrew/bin/python3", "/opt/anaconda3/bin/python3", "/usr/local/bin/python3"]) {
    if (!candidate) continue;
    try {
      // A partially removed NumPy imports as an empty namespace package; the probe uses numpy.random as the rank does.
      execFileSync(candidate, ["-c", "import mlx.core, numpy; numpy.random.default_rng(0)"], { stdio: "ignore", timeout: 60_000 });
      return candidate;
    } catch {
      // try the next interpreter
    }
  }
  return undefined;
}
const python = findPython();
const needPython = python ? false : "no interpreter with mlx and numpy available";

interface Reference {
  modelRevision: string;
  dataRevision: string;
  gradients: string[];
  losses: number[];
  finalParams: string;
  finalParamsDigest: string;
}
const reference = (steps: number): Reference =>
  JSON.parse(execFileSync(python!, [WORKER, "--reference", JSON.stringify({ seed: SEED, steps, learningRate: LR })], { encoding: "utf8", timeout: 120_000 }));

const floats = (b64: string) => {
  const bytes = Buffer.from(b64, "base64");
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
};
const maxDiff = (a: string, b: string) => {
  const x = floats(a);
  const y = floats(b);
  assert.equal(x.length, y.length);
  return x.reduce((m, v, i) => Math.max(m, Math.abs(v - y[i]!)), 0);
};

function planFor(ref: Reference, patch: Partial<DistributedTrainingPlan> = {}): DistributedTrainingPlan {
  return distributedTrainingPlanSchema.parse({
    jobId: "tiny-regression-2rank",
    topology: {
      worldSize: 2,
      ranks: [
        { rank: 0, workerId: "mac-a-rank0", route: "local", host: null },
        { rank: 1, workerId: "mac-a-rank1", route: "local", host: null },
      ],
    },
    model: { id: "orvlet-tiny-mlp-v1", revision: ref.modelRevision },
    data: { id: "synthetic-regression-64", revision: ref.dataRevision },
    seed: SEED,
    steps: 8,
    learningRate: LR,
    checkpointEvery: 4,
    limits: { leaseTtlMs: 20_000, stepTimeoutMs: 60_000, maxGradientBytes: 1_048_576, maxRecoveries: 3, maxSteps: 1_000 },
    ...patch,
  });
}

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dist-1563-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const launcher = (fault?: (rank: number, epoch: number) => Record<string, unknown> | undefined) =>
  createRankLauncher({
    python: python!,
    workerScript: WORKER,
    extraEnv: (rank, epoch) => {
      const value = fault?.(rank.rank, epoch);
      return value ? { ORVLET_RANK_TEST_FAULT: JSON.stringify(value) } : {};
    },
  });

function assertMatchesReference(result: DistributedTrainingResult, ref: Reference) {
  assert.equal(result.status, "completed", result.reason ?? "");
  assert.equal(result.stepsApplied, ref.gradients.length);
  let worst = 0;
  for (let i = 0; i < ref.gradients.length; i++) {
    const diff = maxDiff(result.gradients[i - result.firstStep]!, ref.gradients[i]!);
    worst = Math.max(worst, diff);
    assert.ok(diff < 1e-5, `step ${i} synchronized gradient differs from single-rank reference`);
  }
  const finalDiff = maxDiff(result.finalParams!, ref.finalParams);
  assert.ok(finalDiff < 1e-5, "final parameters differ from single-rank reference");
  console.log(`# max |synchronized - reference| gradient ${worst.toExponential(2)}, final params ${finalDiff.toExponential(2)}, steps ${ref.gradients.length}`);
}

function assertNoDuplicateApplication(result: DistributedTrainingResult) {
  const seen = new Set<string>();
  for (const entry of result.applyLog) {
    assert.equal(entry.duplicate, false, "a rank re-applied an update");
    const key = `${entry.epoch}/${entry.rank}/${entry.step}`;
    assert.ok(!seen.has(key), `duplicate application ${key}`);
    seen.add(key);
  }
}

test("plan schema rejects inconsistent topology, missing hosts and over-limit steps", () => {
  const base = planFor({ modelRevision: "a".repeat(64), dataRevision: "b".repeat(64) } as unknown as Reference);
  const bad = (patch: Record<string, unknown>) => assert.equal(distributedTrainingPlanSchema.safeParse({ ...base, ...patch }).success, false);
  bad({ topology: { worldSize: 3, ranks: base.topology.ranks } });
  bad({ topology: { worldSize: 2, ranks: [base.topology.ranks[0], { ...base.topology.ranks[1], rank: 0 }] } });
  bad({ topology: { worldSize: 2, ranks: [base.topology.ranks[0], { ...base.topology.ranks[1], route: "ssh" }] } });
  bad({ topology: { worldSize: 2, ranks: [base.topology.ranks[0], { ...base.topology.ranks[1], workerId: base.topology.ranks[0]!.workerId }] } });
  bad({ steps: 2_000 });
  bad({ model: { id: "m", revision: "not-a-hash" } });
  assert.equal(distributedTrainingPlanSchema.safeParse(base).success, true);
});

test("two ranks match the single-rank reference, and a fresh coordinator reloads the checkpoint", { skip: needPython, timeout: 240_000 }, async () => {
  const ref = reference(8);
  await withDir(async (dir) => {
    const result = await runDistributedTraining({ plan: planFor(ref), launch: launcher(), checkpointDir: dir });
    assertMatchesReference(result, ref);
    assertNoDuplicateApplication(result);
    assert.equal(result.recoveries, 0);
    assert.equal(result.epochs, 1);
    assert.equal(result.checkpoint?.step, 8);
    assert.equal(result.checkpoint?.paramsDigest, result.finalParamsDigest);
    assert.equal(result.checkpoint?.ranks.length, 2);
    assert.ok(result.losses[7]! < result.losses[0]!, "loss should fall over the tiny job");

    // Reload: a new coordinator and new rank processes resume the committed step-4 state and finish.
    const ref12 = reference(12);
    const resumed = await runDistributedTraining({
      plan: planFor(ref, { steps: 12 }),
      launch: launcher(),
      checkpointDir: dir,
      resume: true,
    });
    assert.equal(resumed.status, "completed", resumed.reason ?? "");
    assert.equal(resumed.firstStep, 8);
    assert.ok(maxDiff(resumed.finalParams!, ref12.finalParams) < 1e-5, "resumed result differs from uninterrupted single-rank reference");
    assert.equal(resumed.applyLog.every((e) => e.step >= 8), true, "resume repeated an already-committed step");
  });
});

test("a rank killed mid-step triggers coordinated recovery without divergent or duplicate updates", { skip: needPython, timeout: 240_000 }, async () => {
  const ref = reference(8);
  await withDir(async (dir) => {
    const result = await runDistributedTraining({
      plan: planFor(ref),
      launch: launcher((rank, epoch) => (rank === 1 && epoch === 1 ? { exitAtStep: 5 } : undefined)),
      checkpointDir: dir,
    });
    assertMatchesReference(result, ref);
    assertNoDuplicateApplication(result);
    assert.equal(result.recoveries, 1);
    assert.equal(result.epochs, 2);
    assert.ok(result.journal.some((e) => e.kind === "rank-failed" && e.rank === 1));
    assert.ok(result.journal.some((e) => e.kind === "recovered" && e.step === 4), "recovery resumes from checkpoint step 4");
    // Steps 4 was applied in epoch 1 and again in epoch 2 only after a coordinated restore.
    assert.ok(result.applyLog.some((e) => e.epoch === 2 && e.step === 4));
  });
});

test("a stale lease is fenced: its late gradient is rejected and never reduced", { skip: needPython, timeout: 240_000 }, async () => {
  const ref = reference(6);
  await withDir(async (dir) => {
    const result = await runDistributedTraining({
      plan: planFor(ref, { steps: 6, checkpointEvery: 3, limits: { leaseTtlMs: 1_500, stepTimeoutMs: 60_000, maxGradientBytes: 1_048_576, maxRecoveries: 2, maxSteps: 1_000 } }),
      launch: launcher((rank, epoch) => (rank === 1 && epoch === 1 ? { holdAtStep: 4, holdGradientMs: 3_500 } : undefined)),
      checkpointDir: dir,
      fenceDrainMs: 4_500,
      startTimeoutMs: 60_000,
    });
    assertMatchesReference(result, ref);
    assertNoDuplicateApplication(result);
    assert.ok(result.journal.some((e) => e.kind === "lease-expired" && e.rank === 1));
    assert.ok(
      result.journal.some((e) => e.kind === "stale-message-rejected" && e.rank === 1 && e.epoch === 1),
      "late gradient from the expired lease must be journaled as rejected",
    );
    assert.equal(result.recoveries, 1);
  });
});

test("a rank with a different model or data revision is refused before any update", { skip: needPython, timeout: 240_000 }, async () => {
  const ref = reference(4);
  await withDir(async (dir) => {
    const result = await runDistributedTraining({
      plan: planFor(ref, { steps: 4 }),
      launch: launcher((rank) => (rank === 1 ? { seedOffset: 1 } : undefined)),
      checkpointDir: dir,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "revision_mismatch");
    assert.equal(result.stepsApplied, 0);
    assert.equal(result.applyLog.length, 0);
    assert.ok(result.journal.some((e) => e.kind === "revision-rejected"));
  });
});

test("resource limits fail the job instead of retrying forever", { skip: needPython, timeout: 240_000 }, async () => {
  const ref = reference(4);
  await withDir(async (dir) => {
    const oversize = await runDistributedTraining({
      plan: planFor(ref, { steps: 4, limits: { leaseTtlMs: 20_000, stepTimeoutMs: 60_000, maxGradientBytes: 64, maxRecoveries: 3, maxSteps: 1_000 } }),
      launch: launcher(),
      checkpointDir: join(dir, "a"),
    });
    assert.equal(oversize.status, "failed");
    assert.equal(oversize.recoveries, 0);
    assert.ok(oversize.journal.some((e) => e.kind === "limit-exceeded"));

    const exhausted = await runDistributedTraining({
      plan: planFor(ref, { steps: 4, limits: { leaseTtlMs: 20_000, stepTimeoutMs: 60_000, maxGradientBytes: 1_048_576, maxRecoveries: 0, maxSteps: 1_000 } }),
      launch: launcher((rank, epoch) => (rank === 0 && epoch === 1 ? { exitAtStep: 1 } : undefined)),
      checkpointDir: join(dir, "b"),
    });
    assert.equal(exhausted.status, "failed");
    assert.equal(exhausted.recoveries, 0);
    assert.ok(exhausted.journal.some((e) => e.kind === "failed"));
  });
});
