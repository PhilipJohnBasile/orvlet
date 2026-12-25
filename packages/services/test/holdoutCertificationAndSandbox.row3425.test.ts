// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Real macOS behavior tests for Row 3425: wired holdout-seal-store certification runner,
// cloud-ceiling internal_eval_only quarantine, APFS clonefile() (cp -c) branching, and
// macOS Seatbelt (sandbox-exec) read-only / workspace-write / network-off isolation.
// Run with: pnpm exec tsx --test packages/services/test/holdoutCertificationAndSandbox.row3425.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { promisify } from "node:util";
import {
  assertNoCloudCeilingExportLeakage,
  classifyEvalArmQuarantine,
  pruneCloudCeilingMirrorEntries,
} from "@orvlet/shared/eval-isolation-gates";
import {
  CertificationLockBusyError,
  HoldoutAlreadySealedError,
  verifyImmutableHoldoutSeal,
} from "@orvlet/shared/node/holdout-seal-store";
import { runHoldoutCertification } from "../src/eval/holdoutCertificationRunner.js";
import {
  cloneApfsWorkspaceBranch,
  materializeEphemeralBaseWorkspace,
  runInSeatbeltEvalSandbox,
} from "../src/eval/apfsSeatbeltEvalSandbox.js";

const execFileAsync = promisify(execFile);

const LEGACY_DEV_TASKS = [
  "agronholm/anyio",
  "pytest-dev/pluggy",
  "rlaope/oh-my-hermes",
  "shuxiachai/academic-commercialization-agent",
  "tobymao/sqlglot",
].map((repo) => ({ id: `dev:${repo}`, repo }));

function makeSealedTasks(repo = "fresh-org/unseen-repo") {
  return Array.from({ length: 60 }, (_, idx) => ({ id: `sealed-${idx}`, repo }));
}

function makeOutcomes(wins: number, losses: number, bothPass = 20) {
  return Array.from({ length: 60 }, (_, idx) => {
    if (idx < wins) return { id: `sealed-${idx}`, candidate: true, baseline: false };
    if (idx < wins + losses) return { id: `sealed-${idx}`, candidate: false, baseline: true };
    if (idx < wins + losses + bothPass) return { id: `sealed-${idx}`, candidate: true, baseline: true };
    return { id: `sealed-${idx}`, candidate: false, baseline: false };
  });
}

test("#3425 HoldoutCertificationRunner enforces score-ONCE O_EXCL sealing under concurrency and cloud-ceiling quarantine", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3425-cert-"));
  t.after(async () => {
    await chmod(join(dir, "seals", "local-cert.json"), 0o644).catch(() => undefined);
    await chmod(join(dir, "seals", "cloud-cert.json"), 0o644).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  const manifestSha = "b".repeat(64);
  const sealPath = join(dir, "seals", "local-cert.json");
  const baseRequest = {
    benchmarkId: "swe-cert-n60-v1",
    holdoutManifestSha256: manifestSha,
    sealPath,
    devTasks: LEGACY_DEV_TASKS,
    sealedTasks: makeSealedTasks(),
    registeredBudgetMs: 120_000,
    baselineBudgetMs: 120_000,
    candidateBudgetMs: 120_000,
    candidate: { modelId: "local-coder-9b", licenseClass: "open_weights" as const },
    baseline: { modelId: "qwen3.5-9b", licenseClass: "open_weights" as const },
    outcomes: makeOutcomes(12, 2, 24),
    sealedAtIso: "2026-12-21T16:00:00.000Z",
  };

  // 1. Concurrent certification race: strictly ONE contender wins and seals; all others fail closed.
  const settled = await Promise.allSettled([
    runHoldoutCertification(baseRequest),
    runHoldoutCertification(baseRequest),
    runHoldoutCertification(baseRequest),
    runHoldoutCertification(baseRequest),
  ]);
  const winners = settled.filter((r) => r.status === "fulfilled");
  const losers = settled.filter((r) => r.status === "rejected");
  assert.equal(winners.length, 1);
  assert.equal(losers.length, 3);
  for (const loser of losers) {
    assert.ok(
      loser.reason instanceof CertificationLockBusyError ||
        loser.reason instanceof HoldoutAlreadySealedError,
      `Expected lock or already-sealed error, got: ${String(loser.reason)}`,
    );
  }

  const receipt = winners[0]!.value;
  assert.equal(receipt.certified, true);
  assert.equal(receipt.netWins, 10);
  assert.equal(receipt.quarantine, "local_open");
  assert.equal(receipt.harvestAllowed, true);
  assert.equal((await stat(sealPath)).mode & 0o777, 0o444);

  const verified = await verifyImmutableHoldoutSeal(sealPath);
  assert.equal(verified.ok, true);
  if (verified.ok) {
    assert.equal(verified.seal.quarantine, "local_open");
    assert.equal(verified.seal.sealSha256, receipt.seal.sealSha256);
  }

  // 2. Subsequent attempt fails closed with HoldoutAlreadySealedError.
  await assert.rejects(() => runHoldoutCertification(baseRequest), HoldoutAlreadySealedError);

  // 3. Cloud-ceiling quarantine: proprietary/cloud arm seals as internal_eval_only and blocks harvest/mirror export.
  const cloudSealPath = join(dir, "seals", "cloud-cert.json");
  const cloudArm = { modelId: "anthropic/claude-opus-ceiling", isCloudHosted: true, licenseClass: "proprietary_cloud" as const };
  assert.equal(classifyEvalArmQuarantine(cloudArm).classification, "internal_eval_only");
  assert.throws(() => assertNoCloudCeilingExportLeakage([baseRequest.candidate, cloudArm]), /quarantine/iu);

  await assert.rejects(
    () =>
      runHoldoutCertification({
        ...baseRequest,
        sealPath: cloudSealPath,
        candidate: cloudArm,
        requireHarvestEligible: true,
      }),
    /Cloud-ceiling quarantine violation/u,
  );
  // Failed harvest-eligibility gate must not have written a seal file.
  await assert.rejects(() => stat(cloudSealPath));

  // Running as internal eval (requireHarvestEligible unset) succeeds and stamps quarantine=internal_eval_only.
  const cloudReceipt = await runHoldoutCertification({
    ...baseRequest,
    sealPath: cloudSealPath,
    candidate: cloudArm,
  });
  assert.equal(cloudReceipt.quarantine, "internal_eval_only");
  assert.equal(cloudReceipt.harvestAllowed, false);
  assert.equal(cloudReceipt.mirrorExportAllowed, false);
  const cloudVerified = await verifyImmutableHoldoutSeal(cloudSealPath);
  assert.equal(cloudVerified.ok, true);
  if (cloudVerified.ok) assert.equal(cloudVerified.seal.quarantine, "internal_eval_only");

  // Mirror pruning strips cloud-ceiling entries deterministically.
  const pruned = pruneCloudCeilingMirrorEntries([
    { modelId: "local-coder-9b", licenseClass: "open_weights" as const },
    cloudArm,
    { modelId: "openai/gpt-5-ceiling" },
  ]);
  assert.deepEqual(pruned.retained.map((x) => x.modelId), ["local-coder-9b"]);
  assert.deepEqual(pruned.prunedIds, ["anthropic/claude-opus-ceiling", "openai/gpt-5-ceiling"]);
});

test(
  "#3425 live macOS APFS clonefile (cp -c) branching and Seatbelt read-only/network-off isolation on temp dir",
  { skip: process.platform !== "darwin" },
  async (t: TestContext) => {
    const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row3425-apfs-sb-")));
    t.after(() => rm(root, { recursive: true, force: true }));

    // 1. Create a real temporary git repo with base + later fix commit (plus fake remote).
    const sourceRepo = join(root, "source-repo");
    await mkdir(sourceRepo, { recursive: true });
    const gitEnv = {
      ...process.env,
      GIT_CONFIG_GLOBAL: "/dev/null",
      GIT_CONFIG_NOSYSTEM: "1",
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@localhost",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@localhost",
    };
    const git = (...args: string[]) =>
      execFileAsync("git", ["-C", sourceRepo, ...args], { env: gitEnv }).then((r) => r.stdout.trim());

    await git("init", "-q", "-b", "main");
    await writeFile(join(sourceRepo, "calc.py"), "def add(a, b):\n    return a - b\n", "utf8");
    await git("add", ".");
    await git("commit", "-qm", "base");
    const baseSha = await git("rev-parse", "HEAD");
    await writeFile(join(sourceRepo, "calc.py"), "def add(a, b):\n    return a + b\n", "utf8");
    await git("add", ".");
    await git("commit", "-qm", "upstream fix");
    const fixSha = await git("rev-parse", "HEAD");
    await git("remote", "add", "origin", "https://example.invalid/repo.git");

    // 2. Materialize single-commit ephemeral workspace via hardened git archive + verifyWorkspace.
    const baseDir = join(root, "eval-base");
    const materialized = await materializeEphemeralBaseWorkspace({
      repoRoot: sourceRepo,
      baseCommit: baseSha,
      fixCommit: fixSha,
      targetDir: baseDir,
    });
    assert.equal(materialized.commits, 1);
    assert.deepEqual(materialized.remotes, []);
    assert.equal(materialized.fixObjectPresent, false);
    assert.equal(materialized.treeMatchesArchive, true);

    // 3. Clone two isolated branches using APFS copy-on-write (`cp -c -R -P`).
    const branchA = await cloneApfsWorkspaceBranch({
      sourceDir: materialized.workspaceDir,
      destinationDir: join(root, "branch-a"),
    });
    const branchB = await cloneApfsWorkspaceBranch({
      sourceDir: materialized.workspaceDir,
      destinationDir: join(root, "branch-b"),
    });
    assert.equal(branchA.mode, "apfs-clonefile");
    assert.ok(branchA.cloneMs >= 0 && Number.isFinite(branchA.cloneMs));

    // Mutate branchA and verify CoW isolation: base and branchB remain byte-identical.
    const beforeInoA = (await stat(join(branchA.destinationDir, "calc.py"))).ino;
    await writeFile(join(branchA.destinationDir, "calc.py"), "def add(a, b):\n    return a + b\n", "utf8");
    assert.match(await readFile(join(branchA.destinationDir, "calc.py"), "utf8"), /return a \+ b/u);
    assert.match(await readFile(join(branchB.destinationDir, "calc.py"), "utf8"), /return a - b/u);
    assert.match(await readFile(join(materialized.workspaceDir, "calc.py"), "utf8"), /return a - b/u);
    assert.notEqual(
      (await stat(join(branchA.destinationDir, "calc.py"))).ino,
      (await stat(join(branchB.destinationDir, "calc.py"))).ino,
    );
    assert.ok(beforeInoA > 0);

    // 4. Seatbelt read-only isolation: write inside workspace is denied with Operation not permitted.
    const roAttempt = await runInSeatbeltEvalSandbox({
      workspaceDir: branchB.destinationDir,
      mode: "read-only",
      argv: ["/bin/sh", "-c", "echo blocked > readonly-probe.txt"],
    });
    assert.equal(roAttempt.refusedBySandbox, true, `stderr: ${roAttempt.stderr}`);
    await assert.rejects(() => stat(join(branchB.destinationDir, "readonly-probe.txt")));

    // 5. Seatbelt workspace-write isolation: in-branch write succeeds, escape write outside branch fails.
    const insideWrite = await runInSeatbeltEvalSandbox({
      workspaceDir: branchA.destinationDir,
      mode: "workspace-write",
      argv: ["/bin/sh", "-c", "echo ok > inside-ok.txt && cat inside-ok.txt"],
    });
    assert.equal(insideWrite.exitCode, 0, insideWrite.stderr);
    assert.equal(insideWrite.stdout.trim(), "ok");

    const escapePath = join(root, "escaped-host-file.txt");
    const escapeWrite = await runInSeatbeltEvalSandbox({
      workspaceDir: branchA.destinationDir,
      mode: "workspace-write",
      argv: ["/bin/sh", "-c", `echo escaped > "${escapePath}"`],
    });
    assert.equal(escapeWrite.refusedBySandbox, true, `stderr: ${escapeWrite.stderr}`);
    await assert.rejects(() => stat(escapePath));

    // 6. Seatbelt network-off isolation: outbound TCP connection to a local loopback listener is denied.
    let receivedConnections = 0;
    const probeServer = createServer((socket) => {
      receivedConnections += 1;
      socket.end();
    });
    await new Promise<void>((done) => probeServer.listen(0, "127.0.0.1", done));
    t.after(() => new Promise<void>((done) => probeServer.close(() => done())));
    const probePort = (probeServer.address() as AddressInfo).port;

    const netProbe = await runInSeatbeltEvalSandbox({
      workspaceDir: branchA.destinationDir,
      mode: "read-only",
      argv: [
        "/usr/bin/python3",
        "-I",
        "-B",
        "-c",
        `import socket; s = socket.create_connection(("127.0.0.1", ${probePort}), timeout=2); s.close()`,
      ],
    });
    assert.equal(netProbe.refusedBySandbox, true, `stdout=${netProbe.stdout} stderr=${netProbe.stderr}`);
    assert.equal(receivedConnections, 0);
  },
);
