// Row 1563: one distributed-training rank over real /usr/bin/ssh to a loopback unprivileged
// test sshd (tests/support/unprivilegedSshd.ts). Run with ORVLET_TEST_SSHD=1; without it every
// test here skips, so the default suite never depends on sshd.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { distributedRunRequestSchema, distributedTrainingPlanSchema, type DistributedTrainingPlan } from "../packages/shared/src/train-and-export/index.ts";
import { runDistributedTraining } from "../packages/desktop/src/main/training/distributedTrainingV153Row1563.ts";
import { DistributedRunServiceV153Row1563 } from "../packages/desktop/src/main/training/distributedRunServiceV153Row1563.ts";
import { readFile } from "node:fs/promises";
import { randomUUID } from "node:crypto";
import { createRankLauncher, sshRankArguments } from "../packages/desktop/src/main/training/distributedRankLauncherV153Row1563.ts";
import { freePort, sshdAvailable, startTestSshd, withoutSshAgent, type TestSshd } from "./support/unprivilegedSshd.ts";

const WORKER = resolve(import.meta.dirname, "../packages/desktop/native/train-worker/orvlet_distributed_rank_row1563.py");
const SEED = 7;
const LR = 0.2;

function findPython(): string | undefined {
  for (const candidate of [process.env.ORVLET_TEST_PYTHON, "/opt/homebrew/bin/python3", "/opt/anaconda3/bin/python3", "/usr/local/bin/python3"]) {
    if (!candidate) continue;
    try {
      execFileSync(candidate, ["-c", "import mlx.core, numpy"], { stdio: "ignore", timeout: 60_000 });
      return candidate;
    } catch {
      // try the next interpreter
    }
  }
  return undefined;
}
const python = findPython();
const gate =
  process.env.ORVLET_TEST_SSHD !== "1"
    ? "set ORVLET_TEST_SSHD=1 to run the loopback sshd rank tests"
    : !sshdAvailable
      ? "no /usr/sbin/sshd on this machine"
      : python
        ? false
        : "no interpreter with mlx and numpy available";

interface Reference {
  modelRevision: string;
  dataRevision: string;
  gradients: string[];
  finalParams: string;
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

function planFor(ref: Reference, steps: number, maxRecoveries = 2): DistributedTrainingPlan {
  return distributedTrainingPlanSchema.parse({
    jobId: "tiny-regression-ssh-rank",
    topology: {
      worldSize: 2,
      ranks: [
        { rank: 0, workerId: "local-rank0", route: "local", host: null },
        { rank: 1, workerId: "ssh-rank1", route: "ssh", host: `${userInfo().username}@127.0.0.1` },
      ],
    },
    model: { id: "orvlet-tiny-mlp-v1", revision: ref.modelRevision },
    data: { id: "synthetic-regression-64", revision: ref.dataRevision },
    seed: SEED,
    steps,
    learningRate: LR,
    checkpointEvery: 2,
    limits: { leaseTtlMs: 30_000, stepTimeoutMs: 90_000, maxGradientBytes: 1_048_576, maxRecoveries, maxSteps: 1_000 },
  });
}

async function withDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-dist-ssh-1563-"));
  try {
    return await fn(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

function launcherFor(sshd: TestSshd, remoteWorkerScript: string) {
  return createRankLauncher({
    python: python!,
    workerScript: WORKER,
    remote: { python: python!, workerScript: remoteWorkerScript },
    ssh: {
      port: sshd.port,
      identityFile: sshd.clientKey,
      identitiesOnly: true,
      userKnownHostsFile: join(sshd.dir, "known_hosts"),
      strictHostKeyChecking: "accept-new",
    },
  });
}

/** A remote worker that injects one fault on its first launch only (marker file), then runs clean. */
async function faultOnceWorker(dir: string, fault: Record<string, unknown>): Promise<string> {
  const path = join(dir, "rank-fault-once.py");
  await writeFile(
    path,
    [
      "import json, os, runpy, sys",
      `marker = ${JSON.stringify(join(dir, "fault-fired"))}`,
      "if not os.path.exists(marker):",
      `    os.environ["ORVLET_RANK_TEST_FAULT"] = json.dumps(${JSON.stringify(fault)})`,
      '    open(marker, "w").close()',
      `sys.argv = [${JSON.stringify(WORKER)}]`,
      `runpy.run_path(${JSON.stringify(WORKER)}, run_name="__main__")`,
      "",
    ].join("\n"),
  );
  return path;
}

async function faultAlwaysWorker(dir: string, fault: Record<string, unknown>): Promise<string> {
  const path = join(dir, "rank-fault-always.py");
  await writeFile(
    path,
    [
      "import json, os, runpy, sys",
      `os.environ["ORVLET_RANK_TEST_FAULT"] = json.dumps(${JSON.stringify(fault)})`,
      `sys.argv = [${JSON.stringify(WORKER)}]`,
      `runpy.run_path(${JSON.stringify(WORKER)}, run_name="__main__")`,
      "",
    ].join("\n"),
  );
  return path;
}

test("ssh rank arguments carry port, identity and known-hosts options before the destination", () => {
  const args = sshRankArguments("user@127.0.0.1", { python: "/opt/python3", workerScript: "/work/rank.py" }, {
    port: 2222,
    identityFile: "/tmp/key",
    identitiesOnly: true,
    userKnownHostsFile: "/tmp/known_hosts",
    strictHostKeyChecking: "accept-new",
  });
  assert.deepEqual(args, [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
    "-p", "2222", "-i", "/tmp/key", "-o", "IdentitiesOnly=yes",
    "-o", "UserKnownHostsFile=/tmp/known_hosts", "-o", "StrictHostKeyChecking=accept-new",
    "--", "user@127.0.0.1", "'/opt/python3' '/work/rank.py'",
  ]);
  // Without options the vector is exactly the pre-existing one.
  assert.deepEqual(sshRankArguments("mac-b", { python: "python3", workerScript: "/w.py" }), [
    "-o", "BatchMode=yes", "-o", "ConnectTimeout=10", "-o", "ServerAliveInterval=5",
    "--", "mac-b", "'python3' '/w.py'",
  ]);
  assert.throws(() => sshRankArguments("h", { python: "p", workerScript: "w" }, { port: 0 }), /not a TCP port/u);
});

test("local + ssh(test-sshd) two-rank run matches the single-rank reference", { skip: gate, timeout: 300_000 }, async () => {
  const ref = reference(4);
  const sshd = await startTestSshd();
  try {
    await withoutSshAgent(async () => {
      await withDir(async (dir) => {
        const result = await runDistributedTraining({
          plan: planFor(ref, 4),
          launch: launcherFor(sshd, WORKER),
          checkpointDir: dir,
        });
        assert.equal(result.status, "completed", result.reason ?? "");
        assert.equal(result.stepsApplied, 4);
        assert.equal(result.recoveries, 0);
        for (let i = 0; i < ref.gradients.length; i++) {
          assert.ok(maxDiff(result.gradients[i]!, ref.gradients[i]!) < 1e-5, `step ${i} gradient differs from reference`);
        }
        assert.ok(maxDiff(result.finalParams!, ref.finalParams) < 1e-5, "final parameters differ from reference");
        assert.equal(result.checkpoint?.ranks.length, 2);
        console.log(`# ssh rank run over 127.0.0.1:${sshd.port} completed; checkpoint step ${result.checkpoint?.step}`);
      });
    });
  } finally {
    await sshd.stop();
  }
});

test("the run service writes summary.json recording route=ssh for the second rank", { skip: gate, timeout: 300_000 }, async () => {
  const sshd = await startTestSshd();
  try {
    await withoutSshAgent(async () => {
      await withDir(async (dir) => {
        const root = join(dir, "distributed");
        const service = new DistributedRunServiceV153Row1563({
          root,
          python: async () => python!,
          rankScript: WORKER,
          env: process.env,
          logger: { info: () => {}, warn: () => {} },
          resolveModel: async () => assert.fail("a selfcheck run resolves no Library model"),
          // The service's own launcher hook, pointed at the real test sshd.
          launcher: () => launcherFor(sshd, WORKER),
        });
        const request = distributedRunRequestSchema.parse({
          op: "runDistributedTraining",
          requestId: randomUUID(),
          workload: { kind: "selfcheck" },
          ranks: [
            { route: "local", host: null },
            { route: "ssh", host: `${userInfo().username}@127.0.0.1` },
          ],
          steps: 2,
          learningRate: LR,
          seed: SEED,
          checkpointEvery: 2,
          remote: { python: python!, workerScript: WORKER },
          limits: { leaseTtlMs: 30_000, stepTimeoutMs: 90_000, maxRecoveries: 0 },
        });
        const summary = await service.run(request, 1);
        assert.equal(summary.status, "completed", summary.reason ?? "");
        assert.equal(summary.stepsApplied, 2);
        // The persisted summary.json — what the Train tab lists after a restart — records the routes.
        const onDisk = JSON.parse(await readFile(join(root, summary.jobId, "summary.json"), "utf8")) as typeof summary;
        assert.deepEqual(
          onDisk.ranks.map((rank) => [rank.rank, rank.route]),
          [[0, "local"], [1, "ssh"]],
          "summary.json records route=ssh for rank 2 (the second rank)",
        );
        assert.equal(onDisk.ranks[1]?.host, `${userInfo().username}@127.0.0.1`);
        assert.equal(onDisk.status, "completed");
        const listed = await service.list();
        assert.equal(listed[0]?.ranks[1]?.route, "ssh");
      });
    });
  } finally {
    await sshd.stop();
  }
});

test("a revision mismatch reported over ssh is refused with zero updates", { skip: gate, timeout: 300_000 }, async () => {
  const ref = reference(2);
  const sshd = await startTestSshd();
  try {
    await withoutSshAgent(async () => {
      await withDir(async (dir) => {
        const result = await runDistributedTraining({
          plan: planFor(ref, 2),
          launch: launcherFor(sshd, await faultAlwaysWorker(dir, { seedOffset: 1 })),
          checkpointDir: join(dir, "ckpt"),
        });
        assert.equal(result.status, "failed");
        assert.equal(result.reason, "revision_mismatch");
        assert.equal(result.stepsApplied, 0);
        assert.equal(result.applyLog.length, 0);
      });
    });
  } finally {
    await sshd.stop();
  }
});

test("killing the ssh rank mid-run recovers from the coordinated checkpoint", { skip: gate, timeout: 300_000 }, async () => {
  const ref = reference(4);
  const sshd = await startTestSshd();
  try {
    await withoutSshAgent(async () => {
      await withDir(async (dir) => {
        const result = await runDistributedTraining({
          plan: planFor(ref, 4),
          launch: launcherFor(sshd, await faultOnceWorker(dir, { exitAtStep: 3 })),
          checkpointDir: join(dir, "ckpt"),
        });
        assert.equal(result.status, "completed", result.reason ?? "");
        assert.equal(result.recoveries, 1);
        assert.ok(result.journal.some((e) => e.kind === "rank-failed" && e.rank === 1));
        assert.ok(maxDiff(result.finalParams!, ref.finalParams) < 1e-5, "recovered parameters differ from reference");
        assert.equal(result.checkpoint?.paramsDigest, result.finalParamsDigest);
      });
    });
  } finally {
    await sshd.stop();
  }
});

test("an ssh rank pointed at a port with no sshd fails visibly, never as success", { skip: gate, timeout: 300_000 }, async () => {
  const ref = reference(2);
  const deadPort = await freePort();
  await withoutSshAgent(async () => {
    await withDir(async (dir) => {
      const launch = createRankLauncher({
        python: python!,
        workerScript: WORKER,
        remote: { python: python!, workerScript: WORKER },
        ssh: { port: deadPort, identitiesOnly: true, userKnownHostsFile: join(dir, "known_hosts"), strictHostKeyChecking: "no" },
      });
      const result = await runDistributedTraining({ plan: planFor(ref, 2, 0), launch, checkpointDir: dir });
      assert.equal(result.status, "failed");
      assert.equal(result.stepsApplied, 0);
      assert.ok(result.journal.some((e) => e.kind === "rank-failed" || e.kind === "failed"), JSON.stringify(result.journal));
      // Row 1563 gate 4: the literal ssh exit code 255 is surfaced, not hidden behind a generic
      // failure. ssh exits 255 on a connection failure; the rank-failure journal detail and the
      // run reason (what the Train card renders) both carry it.
      const failureDetails = result.journal.filter((e) => e.kind === "rank-failed" || e.kind === "failed").map((e) => e.detail).join(" | ");
      assert.match(failureDetails, /code 255/u, `journal details were: ${failureDetails}`);
      assert.match(result.reason ?? "", /code 255/u, `run reason was: ${result.reason}`);
    });
  });
});
