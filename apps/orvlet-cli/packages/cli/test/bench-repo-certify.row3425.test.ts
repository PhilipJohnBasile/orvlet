// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// CLI end-to-end tests wiring @orvlet/shared/node/holdout-seal-store into `orvlet bench repo
// --certify-holdout --holdout-seal` and `orvlet claim verify-hardened` (Row 3425).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/bench-repo-certify.row3425.test.ts
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import { runBenchRepoCli } from "../src/bench-repo-command.js";
import { runClaimProofCiSubcommand } from "../src/claim-proof-ci-command.js";

const LEGACY_DEV = [
  "agronholm/anyio",
  "pytest-dev/pluggy",
  "rlaope/oh-my-hermes",
  "shuxiachai/academic-commercialization-agent",
  "tobymao/sqlglot",
].map((repo) => ({ id: `dev:${repo}`, repo }));

const SEALED = Array.from({ length: 60 }, (_, i) => ({ id: `t-${i}`, repo: "fresh/eval-repo" }));
const OUTCOMES = Array.from({ length: 60 }, (_, i) => ({
  id: `t-${i}`,
  candidate: i < 10 || (i >= 11 && i < 35),
  baseline: i === 10 || (i >= 11 && i < 35),
}));

async function runBench(cwd: string, argv: string[]) {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  let out = "";
  let err = "";
  stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
  stderr.on("data", (c: Buffer) => (err += c.toString("utf8")));
  const code = await runBenchRepoCli({ cwd, argv, stdout, stderr });
  return { code, stdout: out, stderr: err };
}

test("#3425 CLI --certify-holdout seals n=60 once, quarantines cloud ceilings, and verifies via claim verify-hardened", async (t: TestContext) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-cli-certify-"));
  t.after(async () => {
    await chmod(join(dir, "sealed_cert_n60_LOCKED.json"), 0o644).catch(() => undefined);
    await chmod(join(dir, "cloud_cert_n60_LOCKED.json"), 0o644).catch(() => undefined);
    await rm(dir, { recursive: true, force: true });
  });

  const localBundle = {
    schemaVersion: 1,
    benchmarkId: "cli-cert-local-v1",
    holdoutManifestSha256: "c".repeat(64),
    registeredBudgetMs: 90_000,
    baselineBudgetMs: 90_000,
    candidateBudgetMs: 90_000,
    candidate: { modelId: "local-coder-9b", licenseClass: "open_weights" },
    baseline: { modelId: "qwen3.5-9b", licenseClass: "open_weights" },
    devTasks: LEGACY_DEV,
    sealedTasks: SEALED,
    outcomes: OUTCOMES,
    sealedAtIso: "2026-12-21T16:10:00.000Z",
  };
  await writeFile(join(dir, "cert-local.json"), JSON.stringify(localBundle, null, 2), "utf8");

  // 1. Certify once -> exit 0, writes immutable seal.
  const first = await runBench(dir, [
    "--certify-holdout", "cert-local.json",
    "--holdout-seal", "sealed_cert_n60_LOCKED.json",
    "--json",
  ]);
  assert.equal(first.code, 0, first.stderr);
  const firstJson = JSON.parse(first.stdout);
  assert.equal(firstJson.status, "certified");
  assert.equal(firstJson.receipt.quarantine, "local_open");
  assert.equal(firstJson.receipt.netWins, 9);

  // 2. Second attempt against same seal fails closed (score-once).
  const retry = await runBench(dir, [
    "--certify-holdout", "cert-local.json",
    "--holdout-seal", "sealed_cert_n60_LOCKED.json",
    "--json",
  ]);
  assert.equal(retry.code, 1);
  assert.match(retry.stdout, /already sealed/iu);

  // 3. Cloud-ceiling arm with --harvest-output fails closed before sealing.
  await writeFile(
    join(dir, "cert-cloud.json"),
    JSON.stringify({ ...localBundle, candidate: { modelId: "claude-opus-4", isCloudHosted: true } }, null, 2),
    "utf8",
  );
  const blockedHarvest = await runBench(dir, [
    "--certify-holdout", "cert-cloud.json",
    "--holdout-seal", "cloud_cert_n60_LOCKED.json",
    "--harvest-output", "forbidden-harvest.json",
    "--json",
  ]);
  assert.equal(blockedHarvest.code, 1);
  assert.match(blockedHarvest.stdout, /Cloud-ceiling quarantine violation/u);

  // 4. `orvlet claim verify-hardened` verifies the intact holdoutSeal and rejects a tampered seal.
  await writeFile(
    join(dir, "proof-bundle.json"),
    JSON.stringify({ holdoutSeal: { sealPath: "sealed_cert_n60_LOCKED.json" } }, null, 2),
    "utf8",
  );
  const runClaim = async () => {
    const stdout = new PassThrough();
    const stderr = new PassThrough();
    let out = "";
    stdout.on("data", (c: Buffer) => (out += c.toString("utf8")));
    const code = await runClaimProofCiSubcommand({
      cwd: dir,
      argv: ["verify-hardened", "proof-bundle.json", "--json"],
      stdout,
      stderr,
    });
    return { code, payload: JSON.parse(out) };
  };
  const okClaim = await runClaim();
  assert.equal(okClaim.code, 0);
  assert.equal(okClaim.payload.checks.holdoutSeal, true);

  // Tamper with the persisted seal on disk -> verify-hardened fails closed!
  const sealFile = join(dir, "sealed_cert_n60_LOCKED.json");
  await chmod(sealFile, 0o644);
  const tampered = JSON.parse(await readFile(sealFile, "utf8")) as Record<string, unknown>;
  tampered.candidateWins = 11;
  tampered.bothFail = Number(tampered.bothFail) - 1;
  await writeFile(sealFile, JSON.stringify(tampered, null, 2), "utf8");

  const badClaim = await runClaim();
  assert.equal(badClaim.code, 1);
  assert.equal(badClaim.payload.checks.holdoutSeal, false);
});
