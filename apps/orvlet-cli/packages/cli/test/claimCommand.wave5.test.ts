// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/claimCommand.wave5.test.ts
// Offline light CLI commands `orvlet claim validate` and `orvlet claim render`
// (specs/claim-capsules-and-verifier-receipts.md). Pure CPU, no runtime or network.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { test, type TestContext } from "node:test";
import { fileURLToPath } from "node:url";
import { hashClaimCapsuleReceiptData, type ClaimCapsule } from "@orvlet/shared/claim-capsule";
import {
  WISP_VERIFIER_AUDIT_SCHEMA_VERSION,
  canonicalizePythonJson,
  type WispVerifierAuditReceipt,
} from "@orvlet/shared/verifier-receipt";
import { runClaimCommand } from "../src/claim-command.ts";
import { formatCliHelp } from "../src/help.ts";
import { runLightCommand } from "../src/light-commands.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

const SHA_REV = "a".repeat(64);

function capture() {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (chunk) => {
    text += chunk.toString();
  });
  return { stream, text: () => text };
}

async function tempDir(t: TestContext) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-claim-capsule-cli-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function sampleCapsule(overrides: Partial<ClaimCapsule> = {}): ClaimCapsule {
  const data = { passedAssertions: 42, controlObserved: true };
  return {
    version: 1,
    capsule: "wave5-verifier-claim",
    state: "verdict",
    title: "Verifier harness catches silent-success failures",
    claim: "Candidate rev-42 passes all 42 assertions under strict verifier checks.",
    registered: {
      decisionRule: "verdict === PASS && executedAssertions >= 42",
      registeredAt: "2026-11-24T12:00:00Z",
      positiveControl: "Seeded zero-test suite resolves to incomplete",
    },
    environment: { node: "26.12.0", os: "macOS" },
    rerun: { command: "pnpm exec tsx --test packages/shared/test/claimCapsuleAndVerifierReceipt.wave5.test.ts" },
    receipt: {
      sha256: hashClaimCapsuleReceiptData(data),
      recordedAt: "2026-11-24T12:05:00Z",
      positiveControlObserved: true,
      data,
    },
    verdict: {
      outcome: "cleared",
      summary: "All 42 assertions executed and passed; seeded zero-test control failed closed.",
    },
    governance: {
      candidateRevision: "rev-42",
      blindPassBudget: { used: 1, limit: 1 },
      licenseLineage: {
        inputs: [{ artifact: "orvlet-shared", license: "Apache-2.0" }],
      },
    },
    ...overrides,
  };
}

function makeSignedWispReceipt(
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  publicKeyPem: string,
  overrides: Record<string, unknown> = {},
): WispVerifierAuditReceipt {
  const body = {
    schema_version: WISP_VERIFIER_AUDIT_SCHEMA_VERSION,
    mode: "full",
    verifier_revision_sha256: SHA_REV,
    promotion_eligible: true,
    generated_at: "2026-11-24T12:04:00Z",
    negative_summary: { pooled_fp: 0, infra_errors: 0 },
    positive_perturbation_summary: { infra_errors: 0 },
    known_dirty_mutant_summary: { passed: true },
    behavioral_gate_self_tests: { zero_tests_fail: true },
    ...overrides,
  };
  const canonBytes = Buffer.from(canonicalizePythonJson(body), "utf8");
  return {
    ...body,
    signature: {
      alg: "ed25519",
      key_id: createHash("sha256").update(Buffer.from(publicKeyPem, "utf8")).digest("hex").slice(0, 16),
      canonical_payload_sha256: createHash("sha256").update(canonBytes).digest("hex"),
      sig_b64: sign(null, canonBytes, privateKey).toString("base64"),
    },
  } as WispVerifierAuditReceipt;
}

const mainEntry = fileURLToPath(new URL("../src/main.ts", import.meta.url));

function spawnCli(args: string[], cwd: string, home: string): Promise<{ code: number; stdout: string; stderr: string }> {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      ["--import", import.meta.resolve("tsx"), mainEntry, ...args],
      {
        cwd,
        env: { PATH: process.env.PATH, HOME: home, XDG_CONFIG_HOME: join(home, "config"), XDG_DATA_HOME: join(home, "data") },
        timeout: 60_000,
        maxBuffer: 4 * 1024 * 1024,
      },
      (error, stdout, stderr) => resolve({ code: error ? Number(error.code) : 0, stdout, stderr }),
    );
  });
}

test("claim validate and render are light commands and appear in help text", () => {
  assert.equal(isLightCommandInvocation(["claim", "validate", "capsule.json"]), true);
  assert.equal(isLightCommandInvocation(["claim", "render", "capsule.json"]), true);
  assert.match(formatCliHelp("1.0.0"), /claim\s+Preregister benchmark claims or validate and render claim capsules/u);
});

test("orvlet claim validate enforces unified 0 (cleared) / 2 (inconclusive) / 1 (failed) exit codes and Ed25519 key pinning", async (t) => {
  const dir = await tempDir(t);
  const validPath = join(dir, "valid.json");
  await writeFile(validPath, JSON.stringify(sampleCapsule(), null, 2));

  // Exit 0: cleared capsule (text + --json + matching --candidate-revision).
  const okOut = capture();
  const okErr = capture();
  const okCode = await runClaimCommand({
    argv: ["validate", "valid.json", "--candidate-revision", "rev-42"],
    stdout: okOut.stream,
    stderr: okErr.stream,
    cwd: dir,
    version: "test",
  });
  assert.equal(okCode, 0, okErr.text());
  assert.match(okOut.text(), /CLEARED \(cleared\)/u);

  const jsonOut = capture();
  const jsonCode = await runLightCommand({
    argv: ["claim", "validate", "valid.json", "--json", "--candidate-revision", "rev-42"],
    stdin: new PassThrough(),
    stdout: jsonOut.stream,
    stderr: capture().stream,
    env: {},
    cwd: () => dir,
    version: "test",
  });
  assert.equal(jsonCode, 0);
  const jsonReport = JSON.parse(jsonOut.text());
  assert.equal(jsonReport.status, "cleared");
  assert.equal(jsonReport.capsule_sha256, jsonReport.sha256);
  assert.equal(jsonReport.valid, true);
  assert.equal(jsonReport.effectiveStatus, "cleared");
  assert.equal(jsonReport.stale, false);
  assert.equal(jsonReport.checks.preRegistration, true);
  assert.deepEqual(jsonReport.violations, []);
  assert.match(jsonReport.sha256, /^[0-9a-f]{64}$/u);

  // Exit 2: pre-verdict valid state (draft) & verdict inconclusive & missing positive control.
  const draftPath = join(dir, "draft.json");
  await writeFile(
    draftPath,
    JSON.stringify({ capsule: "draft-only", state: "draft", title: "Draft", claim: "Hypothesis under test." }),
  );
  const draftOut = capture();
  assert.equal(
    await runClaimCommand({ argv: ["validate", draftPath, "--json"], stdout: draftOut.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    2,
  );
  assert.equal(JSON.parse(draftOut.text()).status, "inconclusive");

  const inconclusivePath = join(dir, "inconclusive.json");
  await writeFile(
    inconclusivePath,
    JSON.stringify(sampleCapsule({ verdict: { outcome: "inconclusive", summary: "Awaiting repeat runs." } })),
  );
  const incOut = capture();
  assert.equal(
    await runClaimCommand({ argv: ["validate", inconclusivePath, "--json"], stdout: incOut.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    2,
  );
  assert.equal(JSON.parse(incOut.text()).status, "inconclusive");

  const noControlPath = join(dir, "no-control.json");
  await writeFile(
    noControlPath,
    JSON.stringify(sampleCapsule({ receipt: { ...sampleCapsule().receipt!, positiveControlObserved: undefined } })),
  );
  const noCtrlOut = capture();
  assert.equal(
    await runClaimCommand({ argv: ["validate", noControlPath, "--json"], stdout: noCtrlOut.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    2,
  );
  assert.equal(JSON.parse(noCtrlOut.text()).status, "inconclusive");

  // Exit 1: candidate revision flip (stale), post-hoc registration, refuted verdict.
  const staleOut = capture();
  const staleCode = await runClaimCommand({
    argv: ["validate", "valid.json", "--json", "--candidate-revision", "rev-99"],
    stdout: staleOut.stream,
    stderr: capture().stream,
    cwd: dir,
    version: "test",
  });
  assert.equal(staleCode, 1);
  const staleReport = JSON.parse(staleOut.text());
  assert.equal(staleReport.status, "failed");
  assert.equal(staleReport.valid, false);
  assert.equal(staleReport.stale, true);
  assert.equal(staleReport.effectiveStatus, "stale");
  assert.ok(staleReport.reasons.includes("candidate_revision_mismatch"));

  const postHocPath = join(dir, "post-hoc.json");
  await writeFile(
    postHocPath,
    JSON.stringify(
      sampleCapsule({
        receipt: { ...sampleCapsule().receipt!, recordedAt: "2026-11-24T11:00:00Z" },
      }),
    ),
  );
  const badOut = capture();
  const badCode = await runClaimCommand({
    argv: ["validate", postHocPath, "--json"],
    stdout: badOut.stream,
    stderr: capture().stream,
    cwd: dir,
    version: "test",
  });
  assert.equal(badCode, 1);
  const badReport = JSON.parse(badOut.text());
  assert.equal(badReport.status, "failed");
  assert.ok(badReport.reasons.includes("post_hoc_registration"));

  const refutedPath = join(dir, "refuted.json");
  await writeFile(
    refutedPath,
    JSON.stringify(sampleCapsule({ verdict: { outcome: "refuted", summary: "Candidate regressed on held-out slice." } })),
  );
  const refOut = capture();
  assert.equal(
    await runClaimCommand({ argv: ["validate", refutedPath, "--json"], stdout: refOut.stream, stderr: capture().stream, cwd: dir, version: "test" }),
    1,
  );
  const refReport = JSON.parse(refOut.text());
  assert.equal(refReport.status, "failed");
  assert.ok(refReport.violations.some((v: { code: string }) => v.code === "verdict_refuted"));

  // --public-key-file + --require-signature with Python wisp_verifier_fp_audit_v1 receipt.
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { publicKey: otherPub } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const otherPem = otherPub.export({ format: "pem", type: "spki" }).toString();
  const pubKeyPath = join(dir, "owner.pub.pem");
  const otherKeyPath = join(dir, "other.pub.pem");
  await writeFile(pubKeyPath, pubPem);
  await writeFile(otherKeyPath, otherPem);

  const signedAudit = makeSignedWispReceipt(privateKey, pubPem);
  const signedCapsulePath = join(dir, "signed-wisp.json");
  await writeFile(
    signedCapsulePath,
    JSON.stringify(sampleCapsule({ receipt: { ...sampleCapsule().receipt!, verifierReceipt: signedAudit } })),
  );

  // Valid key -> exit 0 (cleared) for both validate and render.
  const keyOkOut = capture();
  assert.equal(
    await runClaimCommand({
      argv: ["validate", signedCapsulePath, "--json", "--public-key-file", pubKeyPath, "--require-signature"],
      stdout: keyOkOut.stream,
      stderr: capture().stream,
      cwd: dir,
      version: "test",
    }),
    0,
  );
  assert.equal(JSON.parse(keyOkOut.text()).status, "cleared");

  const renderSignedOut = capture();
  assert.equal(
    await runClaimCommand({
      argv: ["render", signedCapsulePath, "--public-key-file", pubKeyPath, "--require-signature"],
      stdout: renderSignedOut.stream,
      stderr: capture().stream,
      cwd: dir,
      version: "test",
    }),
    0,
  );
  assert.match(renderSignedOut.text(), /^# Verifier harness catches silent-success failures/u);

  // Wrong pinned key -> exit 1 (failed, verifier_receipt_signature_invalid).
  const keyBadOut = capture();
  assert.equal(
    await runClaimCommand({
      argv: ["validate", signedCapsulePath, "--json", "--public-key-file", otherKeyPath, "--require-signature"],
      stdout: keyBadOut.stream,
      stderr: capture().stream,
      cwd: dir,
      version: "test",
    }),
    1,
  );
  const keyBadReport = JSON.parse(keyBadOut.text());
  assert.equal(keyBadReport.status, "failed");
  assert.ok(keyBadReport.reasons.includes("verifier_receipt_signature_invalid"));

  // Broken JSON / missing file in --json mode still prints valid parseable JSON to stdout and exits 1!
  await writeFile(join(dir, "broken.json"), "{not-json");
  const brokenJsonOut = capture();
  assert.equal(
    await runClaimCommand({
      argv: ["validate", "broken.json", "--json"],
      stdout: brokenJsonOut.stream,
      stderr: capture().stream,
      cwd: dir,
      version: "test",
    }),
    1,
  );
  const brokenParsed = JSON.parse(brokenJsonOut.text());
  assert.equal(brokenParsed.status, "failed");
  assert.equal(brokenParsed.capsule_sha256, null);
  assert.ok(brokenParsed.violations.some((v: { code: string }) => v.code === "invalid_json"));

  // Exit 1 on invalid args, missing file, or invalid JSON.
  for (const argv of [
    ["validate"],
    ["validate", "a.json", "b.json"],
    ["validate", "valid.json", "--unknown-flag"],
    ["validate", "missing.json"],
    ["validate", "broken.json"],
    ["render"],
    ["render", "valid.json", "--json"],
    ["render", "missing.json"],
  ]) {
    const out = capture();
    const err = capture();
    const code = await runClaimCommand({ argv, stdout: out.stream, stderr: err.stream, cwd: dir, version: "test" });
    assert.equal(code, 1, argv.join(" "));
    assert.ok(err.text().length > 0, argv.join(" "));
  }

  // --help returns exit 0.
  for (const argv of [["--help"], ["validate", "--help"], ["render", "--help"]]) {
    const out = capture();
    const code = await runClaimCommand({ argv, stdout: out.stream, stderr: capture().stream, cwd: dir, version: "test" });
    assert.equal(code, 0, argv.join(" "));
    assert.match(out.text(), /validate/u);
    assert.match(out.text(), /render/u);
  }
});

test("orvlet claim render outputs strike-in-place GFM and rejects invalid capsules with exit 2", async (t) => {
  const dir = await tempDir(t);
  const correctedPath = join(dir, "corrected.json");
  await writeFile(
    correctedPath,
    JSON.stringify(
      sampleCapsule({
        state: "corrected",
        corrections: [
          {
            date: "2026-11-25",
            originalText: "42 assertions passed",
            correctedText: "41 assertions passed; 1 skipped test restored",
            reason: "Found one skipped case in fixture.",
          },
        ],
      }),
      null,
      2,
    ),
  );

  const out = capture();
  const err = capture();
  const code = await runClaimCommand({
    argv: ["render", correctedPath],
    stdout: out.stream,
    stderr: err.stream,
    cwd: dir,
    version: "test",
  });
  assert.equal(code, 0, err.text());
  assert.match(out.text(), /^# Verifier harness catches silent-success failures/u);
  assert.match(out.text(), /~~42 assertions passed~~ -> 41 assertions passed; 1 skipped test restored/u);
  assert.match(out.text(), /## Rerun Command/u);

  const invalidPath = join(dir, "invalid.json");
  await writeFile(
    invalidPath,
    JSON.stringify(
      sampleCapsule({
        receipt: { ...sampleCapsule().receipt!, positiveControlObserved: false },
      }),
    ),
  );
  const badErr = capture();
  const badCode = await runClaimCommand({
    argv: ["render", invalidPath],
    stdout: capture().stream,
    stderr: badErr.stream,
    cwd: dir,
    version: "test",
  });
  assert.equal(badCode, 2);
  assert.match(badErr.text(), /missing_positive_control/u);
});

test("real spawned CLI proves exit codes 0 (cleared), 1 (failed), and 2 (inconclusive) plus claim render offline", async (t) => {
  const dir = await tempDir(t);
  const home = join(dir, "home");
  await mkdir(home, { recursive: true });
  await writeFile(join(dir, "cleared.json"), JSON.stringify(sampleCapsule(), null, 2));
  await writeFile(
    join(dir, "inconclusive.json"),
    JSON.stringify(sampleCapsule({ verdict: { outcome: "inconclusive", summary: "Need more samples." } }), null, 2),
  );

  const validated = await spawnCli(["claim", "validate", "cleared.json", "--json", "--candidate-revision", "rev-42"], dir, home);
  assert.equal(validated.code, 0, validated.stderr);
  assert.equal(JSON.parse(validated.stdout).status, "cleared");

  const stale = await spawnCli(["claim", "validate", "cleared.json", "--json", "--candidate-revision", "rev-stale"], dir, home);
  assert.equal(stale.code, 1, stale.stderr);
  assert.equal(JSON.parse(stale.stdout).status, "failed");
  assert.equal(JSON.parse(stale.stdout).effectiveStatus, "stale");

  const inc = await spawnCli(["claim", "validate", "inconclusive.json", "--json"], dir, home);
  assert.equal(inc.code, 2, inc.stderr);
  assert.equal(JSON.parse(inc.stdout).status, "inconclusive");

  const rendered = await spawnCli(["claim", "render", "cleared.json"], dir, home);
  assert.equal(rendered.code, 0, rendered.stderr);
  assert.match(rendered.stdout, /# Verifier harness catches silent-success failures/u);
});
