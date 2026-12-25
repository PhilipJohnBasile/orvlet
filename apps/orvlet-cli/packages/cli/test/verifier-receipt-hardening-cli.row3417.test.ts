// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/verifier-receipt-hardening-cli.row3417.test.ts
// Row #3417: verifies pure-CPU verifier-receipt hardening checks wired into `orvlet claim verify-hardened`
// and `orvlet claim validate`: on-disk anti-TOCTOU staging directory capture (`stageDir`) + symlink refusal +
// frozen-snapshot relative import verification, binary `filesBase64` pins, V1 vs V2 speculative policy
// versioned digests, body-hashed audit uniqueness, and standalone RFC-V02 `pre_registered_capsule` validation
// (including append-only history tamper rejection).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { hashClaimCapsuleReceiptData } from "@orvlet/shared/claim-capsule";
import { resolveSpeculativePolicy } from "@orvlet/shared/verifier-receipt-hardening";
import { runClaimCommand } from "../src/claim-command.js";

function capture() {
  const stream = new PassThrough();
  const chunks: Buffer[] = [];
  stream.on("data", (c: Buffer) => chunks.push(c));
  return { stream, text: () => Buffer.concat(chunks).toString("utf8") };
}

const sha256Buf = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");
const gitBlobBuf = (bytes: Uint8Array) =>
  createHash("sha1").update(`blob ${bytes.byteLength}\0`).update(bytes).digest("hex");

test("Row 3417: anti-TOCTOU on-disk stageDir capture, symlink refusal, binary filesBase64, and real relative import checks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3417-stage-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const stageDir = join(dir, "stage");
  await mkdir(join(stageDir, "config"), { recursive: true });
  const shortlistBytes = Buffer.from(JSON.stringify({ shortlist_k: 4 }), "utf8");
  const helperBytes = Buffer.from("def helper():\n    return 42\n", "utf8");
  const entryBytes = Buffer.from("from .helper import helper\nassert helper() == 42\n", "utf8");
  const binWeights = Buffer.from([0x01, 0x02, 0x03, 0x04, 0xfe, 0xff]);

  await writeFile(join(stageDir, "config", "shortlist.json"), shortlistBytes);
  await writeFile(join(stageDir, "helper.py"), helperBytes);
  await writeFile(join(stageDir, "run.py"), entryBytes);

  const rev = "deadbeef".repeat(5);
  const pins = {
    "config/shortlist.json": { sha256: sha256Buf(shortlistBytes), storage: "git" as const },
    "helper.py": { sha256: sha256Buf(helperBytes), storage: "git" as const },
    "run.py": { sha256: sha256Buf(entryBytes), storage: "git" as const },
    "weights.bin": { sha256: sha256Buf(binWeights), storage: "lfs" as const },
  };
  const lfsPointer = Buffer.from(`version https://git-lfs.github.com/spec/v1\noid sha256:${sha256Buf(binWeights)}\nsize ${binWeights.length}\n`);

  const okBundlePath = join(dir, "stage-ok.json");
  await writeFile(
    okBundlePath,
    JSON.stringify({
      verifierHardening: {
        stagingSnapshot: {
          stageDir: "stage",
          filesBase64: { "weights.bin": binWeights.toString("base64") },
          pins,
          config: { shortlistPath: "config/shortlist.json", shortlist_k: 4, entrypoints: ["run.py"] },
          hubCommit: {
            commit: {
              revision: rev,
              files: [
                { path: "config/shortlist.json", blob_id: gitBlobBuf(shortlistBytes) },
                { path: "helper.py", blob_id: gitBlobBuf(helperBytes) },
                { path: "run.py", blob_id: gitBlobBuf(entryBytes) },
                { path: "weights.bin", blob_id: gitBlobBuf(lfsPointer), lfs: { sha256: sha256Buf(binWeights) } },
              ],
            },
            pin: { revision: rev },
          },
        },
      },
    }),
  );

  const okOut = capture();
  assert.equal(
    await runClaimCommand({ argv: ["verify-hardened", okBundlePath, "--json"], stdout: okOut.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    0,
  );
  const okReport = JSON.parse(okOut.text());
  assert.equal(okReport.checks.stagingSnapshot, true);
  assert.equal(okReport.details.stagingSnapshot.revision, rev);

  // Missing local relative import (`from .missing import nope`) must fail closed on frozen snapshot
  const badImportDir = join(dir, "stage-bad-import");
  await mkdir(join(badImportDir, "config"), { recursive: true });
  const badEntry = Buffer.from("from .missing_mod import nope\n", "utf8");
  await writeFile(join(badImportDir, "config", "shortlist.json"), shortlistBytes);
  await writeFile(join(badImportDir, "run.py"), badEntry);
  const badImportPath = join(dir, "bad-import.json");
  await writeFile(
    badImportPath,
    JSON.stringify({
      verifierHardening: {
        stagingSnapshot: {
          stageDir: "stage-bad-import",
          pins: {
            "config/shortlist.json": { sha256: sha256Buf(shortlistBytes), storage: "git" },
            "run.py": { sha256: sha256Buf(badEntry), storage: "git" },
          },
          config: { shortlistPath: "config/shortlist.json", shortlist_k: 4, entrypoints: ["run.py"] },
        },
      },
    }),
  );
  const badImportOut = capture();
  assert.equal(
    await runClaimCommand({ argv: ["verify-hardened", badImportPath, "--json"], stdout: badImportOut.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    1,
  );
  assert.ok(JSON.parse(badImportOut.text()).violations.some((v: { reason: string }) => v.reason === "invalid-staging-local-imports"));

  // Symlink inside staging directory must be refused fail-closed before reading bytes
  await writeFile(join(dir, "outside.txt"), "secret");
  await symlink(join(dir, "outside.txt"), join(stageDir, "escape.txt"));
  const symOut = capture();
  assert.equal(
    await runClaimCommand({ argv: ["verify-hardened", okBundlePath, "--json"], stdout: symOut.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    1,
  );
  assert.ok(JSON.parse(symOut.text()).violations.some((v: { reason: string }) => v.reason === "staging-symlink-forbidden"));
});

test("Row 3417: standalone RFC-V02 pre_registered_capsule & append-only history checks in both verify-hardened and validate", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3417-capsule-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const datasetSha = "1".repeat(64);
  const stageSha = "2".repeat(64);
  const rules = {
    registered_at: "2026-12-01T00:00:00Z",
    dataset_slice_sha256: datasetSha,
    positive_control: "clean-seed",
    known_dirty_mutants: ["mutant-skip"],
    teacher_baseline: "teacher-ref",
    stage_snapshot_shas: { eval: stageSha },
    rerun_command: "orvlet claim validate capsule.json",
    fixed_work_tokens: 1024,
  };
  const registeredSha256 = hashClaimCapsuleReceiptData(rules);
  const mkReceipt = (control: string, outcome: "passed" | "killed", sec: number) => {
    const header = {
      recorded_at: `2026-12-01T00:05:0${sec}Z`,
      stage: "eval",
      stage_snapshot_sha256: stageSha,
      dataset_slice_sha256: datasetSha,
      control,
      outcome,
      unprivileged: true,
      contention_samples: 0,
      work_tokens: 1024,
      ms_per_token: 1.25,
    };
    const receipt_sha256 = hashClaimCapsuleReceiptData(["rcpt", control]);
    return { full: { ...header, receipt_sha256 }, headerHash: hashClaimCapsuleReceiptData(header) };
  };
  const r1 = mkReceipt("clean-seed", "passed", 1);
  const r2 = mkReceipt("teacher-ref", "passed", 2);
  const r3 = mkReceipt("mutant-skip", "killed", 3);

  const v1Capsule = { pre_registered_capsule: rules, receipts: [r1.full, r2.full, r3.full], corrections: [] };
  const v1Sha = hashClaimCapsuleReceiptData(v1Capsule);
  const v2Capsule = {
    ...v1Capsule,
    corrections: [{ recorded_at: "2026-12-01T00:10:00Z", reason: "Noted clock skew", receipt_sha256: r1.full.receipt_sha256 }],
  };
  const rewrittenCapsule = { ...v1Capsule, receipts: [r2.full, r1.full, r3.full] };

  const headers = {
    [r1.full.receipt_sha256]: r1.headerHash,
    [r2.full.receipt_sha256]: r2.headerHash,
    [r3.full.receipt_sha256]: r3.headerHash,
  };
  const headersPath = join(dir, "headers.json");
  const v1Path = join(dir, "capsule-v1.json");
  const v2Path = join(dir, "capsule-v2.json");
  const rewrittenPath = join(dir, "capsule-rewritten.json");
  await writeFile(headersPath, JSON.stringify(headers));
  await writeFile(v1Path, JSON.stringify(v1Capsule));
  await writeFile(v2Path, JSON.stringify(v2Capsule));
  await writeFile(rewrittenPath, JSON.stringify(rewrittenCapsule));

  // 1. Standalone pre_registered_capsule passes `orvlet claim verify-hardened` with append-only prior
  const vhOut = capture();
  assert.equal(
    await runClaimCommand({
      argv: [
        "verify-hardened", v2Path,
        "--registered-sha256", registeredSha256,
        "--verified-headers-file", headersPath,
        "--prior-capsule-file", v1Path,
        "--prior-sha256", v1Sha,
        "--json",
      ],
      stdout: vhOut.stream,
      stderr: capture().stream,
      cwd: dir,
      version: "test",
    }),
    0,
  );
  assert.equal(JSON.parse(vhOut.text()).checks.preRegisteredCapsule, true);

  // 2. Standalone pre_registered_capsule passes `orvlet claim validate`
  const valOut = capture();
  assert.equal(
    await runClaimCommand({
      argv: [
        "validate", v2Path,
        "--registered-sha256", registeredSha256,
        "--verified-headers-file", headersPath,
        "--prior-capsule-file", v1Path,
        "--prior-sha256", v1Sha,
        "--json",
      ],
      stdout: valOut.stream,
      stderr: capture().stream,
      cwd: dir,
      version: "test",
    }),
    0,
  );
  assert.equal(JSON.parse(valOut.text()).status, "cleared");

  // 3. History rewrite fails closed with `capsule-history-rewritten` in BOTH commands
  for (const sub of ["verify-hardened", "validate"] as const) {
    const rwOut = capture();
    assert.equal(
      await runClaimCommand({
        argv: [
          sub, rewrittenPath,
          "--registered-sha256", registeredSha256,
          "--verified-headers-file", headersPath,
          "--prior-capsule-file", v1Path,
          "--prior-sha256", v1Sha,
          "--json",
        ],
        stdout: rwOut.stream,
        stderr: capture().stream,
        cwd: dir,
        version: "test",
      }),
      1,
      sub,
    );
    assert.match(rwOut.text(), /capsule-history-rewritten/u);
  }
});

test("Row 3417: V1 vs V2 speculative policy versioned digest distinction enforced by CLI", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-row3417-spec-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const v1 = resolveSpeculativePolicy({ maxPld: 2, maxNeural: 3 });
  const v2 = resolveSpeculativePolicy({ maxPld: 2, maxNeural: 3, swapAlternate: false });
  assert.equal(v1.ok && v2.ok, true);
  if (!v1.ok || !v2.ok) throw new Error("unexpected");
  assert.equal(v1.version, 1);
  assert.equal(v2.version, 2);
  assert.notEqual(v1.digest, v2.digest, "V1 legacy digest must stay distinct from explicit V2 digest");

  const mismatchedPath = join(dir, "spec-version-mismatch.json");
  await writeFile(
    mismatchedPath,
    JSON.stringify({
      verifierHardening: {
        speculativeReachability: {
          policy: { maxPld: 2, maxNeural: 3, swapAlternate: false },
          receipt: {
            policySha256: v1.digest, // V1 digest passed against V2 policy -> must fail closed!
            budget: 8,
            rounds: [{ source: "neural", proposals: ["token", "eos"] }],
            emitted: 2,
            accepted: 2,
            swaps: 0,
            alternateHits: 0,
            finish: "eos",
          },
        },
      },
    }),
  );
  const out = capture();
  assert.equal(
    await runClaimCommand({ argv: ["verify-hardened", mismatchedPath, "--json"], stdout: out.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    1,
  );
  assert.ok(JSON.parse(out.text()).violations.some((v: { reason: string }) => v.reason === "speculative-policy-mismatch"));
});
