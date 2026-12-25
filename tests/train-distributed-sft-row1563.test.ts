// Row 1563: real licensed model (SmolLM-135M-Instruct, Apache-2.0) with LoRA across two ranks, and the ssh route.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { chmod, mkdtemp, rm, writeFile } from "node:fs/promises";
import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { distributedTrainingPlanSchema, type DistributedTrainingPlan } from "../packages/shared/src/train-and-export/index.ts";
import { runDistributedTraining, type DistributedTrainingResult } from "../packages/desktop/src/main/training/distributedTrainingV153Row1563.ts";
import { createRankLauncher, shellQuote, sshRankArguments } from "../packages/desktop/src/main/training/distributedRankLauncherV153Row1563.ts";

const WORKER = resolve(import.meta.dirname, "../packages/desktop/native/train-worker/orvlet_distributed_rank_row1563.py");
const MODEL = process.env.ORVLET_TEST_SFT_MODEL ?? join(homedir(), ".orvlet/models/mlx-community--SmolLM-135M-Instruct-fp16");
const MLX_LM_PYTHON = process.env.ORVLET_TEST_MLXLM_PYTHON ?? join(homedir(), "venvs/mtplx-253/bin/python");
const SEED = 7;
const LR = 0.02;

function canRun(python: string, code: string): boolean {
  try {
    execFileSync(python, ["-c", code], { stdio: "ignore", timeout: 60_000 });
    return true;
  } catch {
    return false;
  }
}
const sftSkip = existsSync(join(MODEL, "model.safetensors")) && existsSync(MLX_LM_PYTHON) && canRun(MLX_LM_PYTHON, "import mlx.core, mlx_lm, numpy")
  ? false
  : "no licensed local model or no Python with mlx-lm available";

const DATA = [
  "The quick brown fox jumps over the lazy dog near the river bank.",
  "Orvlet trains small language models on a Mac with LoRA adapters.",
  "Distributed gradient training synchronizes updates across several ranks.",
  "A checkpoint records the parameters so that a failed rank can recover.",
  "Leases and fencing tokens stop a stale worker from changing the result.",
  "The coordinator averages gradients weighted by the number of tokens.",
  "Local first software keeps user data on the machine where it was made.",
  "Each rank holds a disjoint shard of the declared dataset revision.",
];

interface Reference {
  modelRevision: string;
  dataRevision: string;
  gradients: string[];
  losses: number[];
  finalParams: string;
  finalParamsDigest: string;
}
const floats = (b64: string) => {
  const bytes = Buffer.from(b64, "base64");
  return new Float32Array(bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength));
};
const relativeDiff = (a: string, b: string) => {
  const x = floats(a);
  const y = floats(b);
  assert.equal(x.length, y.length);
  let diff = 0;
  let norm = 0;
  for (let i = 0; i < x.length; i++) {
    diff = Math.max(diff, Math.abs(x[i]! - y[i]!));
    norm = Math.max(norm, Math.abs(y[i]!));
  }
  return { diff, norm };
};

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dist-sft-1563-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

const workloadFor = (dataPath: string) =>
  ({ kind: "sft-lora", modelPath: MODEL, dataPath, loraRank: 8, loraScale: 20, numLayers: 4, maxSequenceLength: 64, device: "cpu" }) as const;

const reference = (dataPath: string, steps: number): Reference =>
  JSON.parse(
    execFileSync(MLX_LM_PYTHON, [WORKER, "--reference", JSON.stringify({ seed: SEED, steps, learningRate: LR, workload: workloadFor(dataPath) })], {
      encoding: "utf8",
      timeout: 600_000,
      maxBuffer: 512 * 1024 * 1024,
    }),
  );

function sftPlan(ref: Reference, dataPath: string, patch: Partial<DistributedTrainingPlan> = {}): DistributedTrainingPlan {
  return distributedTrainingPlanSchema.parse({
    jobId: "smollm-lora-2rank",
    topology: {
      worldSize: 2,
      ranks: [
        { rank: 0, workerId: "mac-a-rank0", route: "local", host: null },
        { rank: 1, workerId: "mac-a-rank1", route: "local", host: null },
      ],
    },
    model: { id: "mlx-community/SmolLM-135M-Instruct-fp16", revision: ref.modelRevision },
    data: { id: "tiny-sentences.jsonl", revision: ref.dataRevision },
    workload: workloadFor(dataPath),
    seed: SEED,
    steps: 6,
    learningRate: LR,
    checkpointEvery: 3,
    limits: { leaseTtlMs: 120_000, stepTimeoutMs: 300_000, maxGradientBytes: 16 * 1024 * 1024, maxRecoveries: 2, maxSteps: 1_000 },
    ...patch,
  });
}

const sftLauncher = (fault?: (rank: number, epoch: number) => Record<string, unknown> | undefined) =>
  createRankLauncher({
    python: MLX_LM_PYTHON,
    workerScript: WORKER,
    extraEnv: (rank, epoch) => {
      const value = fault?.(rank.rank, epoch);
      return value ? { ORVLET_RANK_TEST_FAULT: JSON.stringify(value) } : {};
    },
  });

function assertMatchesSftReference(result: DistributedTrainingResult, ref: Reference) {
  assert.equal(result.status, "completed", result.reason ?? "");
  assert.equal(result.stepsApplied, ref.gradients.length);
  let worst = 0;
  for (let i = 0; i < ref.gradients.length; i++) {
    const { diff, norm } = relativeDiff(result.gradients[i - result.firstStep]!, ref.gradients[i]!);
    worst = Math.max(worst, diff / Math.max(norm, 1e-12));
    assert.ok(diff <= 1e-3 * Math.max(norm, 1e-6), `step ${i}: synchronized LoRA gradient differs from the single-rank reference (${diff} vs scale ${norm})`);
  }
  const finalDiff = relativeDiff(result.finalParams!, ref.finalParams);
  assert.ok(finalDiff.diff <= 1e-3 * Math.max(finalDiff.norm, 1e-6), "final LoRA parameters differ from the single-rank reference");
  console.log(`# SFT/LoRA: max relative gradient difference ${worst.toExponential(2)}, final parameter difference ${finalDiff.diff.toExponential(2)}, loss ${ref.losses[0]!.toFixed(4)} -> ${ref.losses.at(-1)!.toFixed(4)}`);
}

test("two ranks fine-tune a real licensed model with LoRA and match the single-rank reference", { skip: sftSkip, timeout: 900_000 }, async () => {
  await withDir(async (dir) => {
    const dataPath = join(dir, "data.jsonl");
    await writeFile(dataPath, DATA.map((text) => JSON.stringify({ text })).join("\n") + "\n");
    const ref = reference(dataPath, 6);
    assert.ok(ref.losses.at(-1)! < ref.losses[0]!, "the reference job reduces its loss");
    const result = await runDistributedTraining({ plan: sftPlan(ref, dataPath), launch: sftLauncher(), checkpointDir: join(dir, "ckpt"), startTimeoutMs: 240_000 });
    assertMatchesSftReference(result, ref);
    assert.ok(result.losses.at(-1)! < result.losses[0]!, "the distributed job reduces its loss");
    assert.deepEqual(result.applyLog.filter((entry) => entry.duplicate), []);
    assert.equal(result.checkpoint?.step, 6);
  });
});

test("a killed rank during real LoRA training recovers from the coordinated checkpoint without divergence", { skip: sftSkip, timeout: 900_000 }, async () => {
  await withDir(async (dir) => {
    const dataPath = join(dir, "data.jsonl");
    await writeFile(dataPath, DATA.map((text) => JSON.stringify({ text })).join("\n") + "\n");
    const ref = reference(dataPath, 6);
    const result = await runDistributedTraining({
      plan: sftPlan(ref, dataPath),
      launch: sftLauncher((rank, epoch) => (rank === 1 && epoch === 1 ? { exitAtStep: 4 } : undefined)),
      checkpointDir: join(dir, "ckpt"),
      startTimeoutMs: 240_000,
    });
    assertMatchesSftReference(result, ref);
    assert.equal(result.recoveries, 1);
    const seen = new Set<string>();
    for (const entry of result.applyLog) {
      assert.equal(entry.duplicate, false);
      const key = `${entry.epoch}/${entry.rank}/${entry.step}`;
      assert.ok(!seen.has(key));
      seen.add(key);
    }
  });
});

test("a rank whose model or dataset differs is refused before any update", { skip: sftSkip, timeout: 600_000 }, async () => {
  await withDir(async (dir) => {
    const dataPath = join(dir, "data.jsonl");
    await writeFile(dataPath, DATA.map((text) => JSON.stringify({ text })).join("\n") + "\n");
    const ref = reference(dataPath, 1);
    const result = await runDistributedTraining({
      plan: sftPlan({ ...ref, dataRevision: "0".repeat(64) }, dataPath),
      launch: sftLauncher(),
      checkpointDir: join(dir, "ckpt"),
      startTimeoutMs: 240_000,
    });
    assert.equal(result.status, "failed");
    assert.equal(result.reason, "revision_mismatch");
    assert.equal(result.stepsApplied, 0);
  });
});

test("a missing model fails the job once as a setup error instead of retrying recoveries", { skip: sftSkip, timeout: 300_000 }, async () => {
  await withDir(async (dir) => {
    const dataPath = join(dir, "data.jsonl");
    await writeFile(dataPath, DATA.map((text) => JSON.stringify({ text })).join("\n") + "\n");
    const ref = { modelRevision: "1".repeat(64), dataRevision: "2".repeat(64), gradients: [], losses: [], finalParams: "", finalParamsDigest: "" };
    const plan = sftPlan(ref, dataPath, { workload: { ...workloadFor(dataPath), modelPath: join(dir, "no-such-model") } });
    const result = await runDistributedTraining({ plan, launch: sftLauncher(), checkpointDir: join(dir, "ckpt"), startTimeoutMs: 120_000 });
    assert.equal(result.status, "failed");
    assert.equal(result.recoveries, 0);
    assert.match(result.reason ?? "", /rejected init: setup_failed/u);
  });
});

test("a rank line larger than the 64 KiB default is delivered whole when the launcher raises the limit (LoRA gradients are hundreds of KB)", async () => {
  const { startTrainingProcess } = await import("../packages/desktop/src/main/training/trainingProcess.ts");
  const run = async (maxLineBytes?: number) => {
    const lines: string[] = [];
    const child = startTrainingProcess({
      command: "/bin/sh",
      args: ["-c", "head -c 400000 /dev/zero | tr '\\0' 'a'; echo; echo short"],
      env: { PATH: "/usr/bin:/bin" },
      onLine: (line) => lines.push(line),
      ...(maxLineBytes ? { maxLineBytes } : {}),
    });
    await child.exited;
    return lines;
  };
  const dropped = await run();
  assert.ok(dropped.every((line) => line.length < 400_000), "the default limit drops an oversized line");
  const kept = await run(1024 * 1024);
  assert.equal(kept[0]?.length, 400_000);
  assert.equal(kept.at(-1), "short");
});

// ---- ssh route -------------------------------------------------------------------------------------------

/**
 * A stand-in `ssh` client. Like ssh it parses its own options (`-o value`), stops at `--`, takes the destination,
 * and hands everything after it to a shell as ONE string (that is how the remote login shell receives it). It runs
 * the string locally instead of opening a network connection, so it exercises Orvlet's command construction and
 * the stdio protocol through the ssh process, but not a network, authentication or a second machine.
 */
async function writeSshStub(dir: string, logFile: string): Promise<string> {
  const stub = join(dir, "ssh-stub");
  await writeFile(
    stub,
    `#!/bin/sh
args_log="${logFile}"
: >> "$args_log"
while [ $# -gt 0 ]; do
  case "$1" in
    -o) shift 2 ;;
    --) shift; break ;;
    -*) echo "unsupported option $1" >&2; exit 64 ;;
    *) break ;;
  esac
done
host="$1"; shift
printf 'host=%s command=%s\\n' "$host" "$*" >> "$args_log"
exec /bin/sh -c "$*"
`,
  );
  await chmod(stub, 0o755);
  return stub;
}

// The first interpreter whose MLX and NumPy actually import (a partially removed NumPy imports as an
// empty namespace package, so the probe calls numpy.random as the rank does).
const SELFCHECK_PYTHON = [process.env.ORVLET_TEST_PYTHON, "/opt/homebrew/bin/python3", "/opt/anaconda3/bin/python3", "/usr/local/bin/python3"]
  .find((candidate): candidate is string => Boolean(candidate) && canRun(candidate!, "import mlx.core, numpy; numpy.random.default_rng(0)"));
const selfcheckSkip = SELFCHECK_PYTHON ? false : "no interpreter with mlx and numpy available";

test("the ssh argument vector keeps the host out of option position and quotes the remote command", () => {
  const args = sshRankArguments("user@mac-b.local", { python: "/opt/py thon/bin/python3", workerScript: "/work/it's rank.py" });
  const separator = args.indexOf("--");
  assert.ok(separator >= 0 && args[separator + 1] === "user@mac-b.local" && args.length === separator + 3);
  assert.equal(args[separator + 2], `'/opt/py thon/bin/python3' '/work/it'\\''s rank.py'`);
  assert.equal(shellQuote("a b"), "'a b'");
  assert.ok(args.includes("BatchMode=yes"));
  for (const host of ["-oProxyCommand=evil", "", "a b", "host;rm"]) {
    const plan = {
      jobId: "ssh-host-check",
      topology: { worldSize: 2, ranks: [{ rank: 0, workerId: "a", route: "local", host: null }, { rank: 1, workerId: "b", route: "ssh", host }] },
      model: { id: "m", revision: "a".repeat(64) },
      data: { id: "d", revision: "b".repeat(64) },
      seed: 1,
      steps: 1,
      learningRate: 0.1,
      checkpointEvery: 0,
      limits: { leaseTtlMs: 1000, stepTimeoutMs: 1000, maxGradientBytes: 1000, maxRecoveries: 0, maxSteps: 10 },
    };
    assert.equal(distributedTrainingPlanSchema.safeParse(plan).success, false, `host ${JSON.stringify(host)} must be refused`);
  }
});

test("two ssh-routed ranks complete the self-check job through the ssh process and match the reference", { skip: selfcheckSkip, timeout: 240_000 }, async () => {
  await withDir(async (dir) => {
    const python = SELFCHECK_PYTHON!;
    const ref = JSON.parse(execFileSync(python, [WORKER, "--reference", JSON.stringify({ seed: SEED, steps: 6, learningRate: 0.2 })], { encoding: "utf8", timeout: 120_000 })) as Reference;
    const log = join(dir, "ssh.log");
    const plan = distributedTrainingPlanSchema.parse({
      jobId: "ssh-stub-2rank",
      topology: {
        worldSize: 2,
        ranks: [
          { rank: 0, workerId: "remote-a", route: "ssh", host: "mac-b.local" },
          { rank: 1, workerId: "remote-b", route: "ssh", host: "user@mac-c.local" },
        ],
      },
      model: { id: "orvlet-tiny-mlp-v1", revision: ref.modelRevision },
      data: { id: "synthetic-regression-64", revision: ref.dataRevision },
      seed: SEED,
      steps: 6,
      learningRate: 0.2,
      checkpointEvery: 3,
      limits: { leaseTtlMs: 30_000, stepTimeoutMs: 60_000, maxGradientBytes: 1_048_576, maxRecoveries: 1, maxSteps: 100 },
    });
    const launch = createRankLauncher({
      python,
      workerScript: WORKER,
      sshExecutable: await writeSshStub(dir, log),
      remote: { python, workerScript: WORKER },
    });
    const result = await runDistributedTraining({ plan, launch, checkpointDir: join(dir, "ckpt") });
    assert.equal(result.status, "completed", result.reason ?? "");
    let worst = 0;
    for (let i = 0; i < ref.gradients.length; i++) worst = Math.max(worst, relativeDiff(result.gradients[i]!, ref.gradients[i]!).diff);
    assert.ok(worst < 1e-5, `ssh-routed gradients differ from the reference by ${worst}`);
    const { readFile } = await import("node:fs/promises");
    const text = await readFile(log, "utf8");
    const quotedPython = python.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&");
    assert.match(text, new RegExp(`host=mac-b\\.local command='${quotedPython}' '.*orvlet_distributed_rank_row1563\\.py'`, "u"));
    assert.match(text, /host=user@mac-c\.local command=/u);
  });
});
