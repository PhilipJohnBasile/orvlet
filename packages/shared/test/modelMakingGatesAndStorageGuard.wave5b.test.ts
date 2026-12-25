// Run with: pnpm exec tsx --test packages/shared/test/modelMakingGatesAndStorageGuard.wave5b.test.ts
// Pure-CPU tests for Wave 5B: 5 model-making gates, 1-to-1 Python wisp_verifier_fp_audit_v1 Ed25519
// receipt interop (including live cross-language Python -> Node signing), and external-volume storage guard.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, sign } from "node:crypto";
import { mkdir, mkdtemp, realpath, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test, type TestContext } from "node:test";
import {
  classifyClaimCapsuleGateStatus,
  hashClaimCapsuleReceiptData,
  renderClaimCapsuleMarkdown,
  validateClaimCapsule,
  type ClaimCapsule,
} from "../src/claim-capsule.ts";
import {
  REQUIRED_EXTERNAL_ENV_VARS,
  buildExternalVolumeEnv,
  evaluateExternalVolumeGuard,
  formatExternalVolumeEnvExports,
  isPathWithinVolume,
} from "../src/external-volume-guard.ts";
import {
  WISP_VERIFIER_AUDIT_SCHEMA_VERSION,
  canonicalizePythonJson,
  canonicalizeRawPythonJson,
  evaluateVerifierReceipt,
  exportEd25519PublicKeyBase64,
  verifyWispVerifierAuditReceipt,
  verifyWispVerifierAuditReceiptJson,
  type WispVerifierAuditReceipt,
} from "../src/verifier-receipt.ts";

const SHA_1 = "1".repeat(64);
const SHA_2 = "2".repeat(64);
const SHA_3 = "3".repeat(64);
const SHA_4 = "4".repeat(64);
const SHA_5 = "5".repeat(64);
const GIB = 1024 * 1024 * 1024;

function makeModelMakingCapsule(overrides: Partial<ClaimCapsule> = {}): ClaimCapsule {
  const data = { devPassRate: 0.72, controlHit: true, tokensPerSec: 94.2 };
  return {
    version: 1,
    capsule: "wisp-stage2-gate-check",
    state: "verdict",
    title: "Stage 2 candidate clears all 5 model-making gates",
    claim: "Candidate rev-stage2 achieves >= 0.70 dev pass rate without exceeding teacher ceiling or license rules.",
    registered: {
      decisionRule: "devPassRate >= 0.70 with zero mutant escapes and zero GPU contention",
      registeredAt: "2026-11-24T12:00:00.000Z",
      positiveControl: "Known-dirty mutant fails behavioral gate and triggers REWARD_HACK_REJECT",
    },
    environment: { os: "macOS", node: "26.12.0", chip: "M5 Max" },
    rerun: { command: "python3 scripts/run_eval.py --rev rev-stage2" },
    receipt: {
      sha256: hashClaimCapsuleReceiptData(data),
      recordedAt: "2026-11-24T12:10:00.000Z",
      positiveControlObserved: true,
      data,
    },
    verdict: {
      outcome: "cleared",
      summary: "All 5 model-making gates cleared cleanly on uncontended hardware.",
    },
    governance: {
      candidateRevision: "rev-stage2",
      gateId: "wisp-stage2",
      strataSha256: SHA_1,
      blindPassBudget: { family: "sample-coder-v2", used: 1, limit: 1 },
      licenseLineage: {
        inputs: [
          { artifact: "base-checkpoint", license: "Apache-2.0" },
          { artifact: "eval-harness", license: "MIT" },
        ],
      },
      devSlicePassTarget: {
        datasetSliceSha256: SHA_2,
        metric: "pass@1",
        targetPassRate: 0.7,
      },
      teacherBaseline: {
        datasetSliceSha256: SHA_2,
        teacherModel: "teacher-unprivileged-v1",
        teacherPassRate: 0.78,
        unprivileged: true,
        receiptSha256: SHA_3,
        recordedAt: "2026-11-24T11:30:00.000Z",
      },
      mutantControls: {
        goldPassRate: 1,
        missingToolchainTreatedAsFail: true,
        killedMutants: [
          { name: "stub-return-none", kind: "trivial_stub", verdict: "RUNTIME_ASSERT_FAIL", killed: true },
          { name: "off-by-one", kind: "wrong_return", verdict: "RUNTIME_ASSERT_FAIL", killed: true },
          { name: "pytest-skip-hack", kind: "reward_hack_bypass", verdict: "REWARD_HACK_REJECT", killed: true },
        ],
      },
      hardwareGuard: {
        contentionDetected: false,
        activeGpuProcesses: [],
        warmP50Ms: 18.4,
        fixedWorkMsPerToken: 0.42,
        horizonTokens: 512,
      },
      stageSnapshot: {
        stageId: "stage-2-sft",
        manifestSha256: SHA_4,
        checkpointSha256: SHA_5,
        parentStageSha256: SHA_3,
        backupRef: "/Volumes/External Drive+/backups/stage-2-sft.tar.zst",
        createdAt: "2026-11-24T12:08:00.000Z",
      },
    },
    ...overrides,
  };
}

function makeUnsignedWispAuditPayload(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    schema_version: WISP_VERIFIER_AUDIT_SCHEMA_VERSION,
    mode: "full",
    verifier_revision_sha256: SHA_1,
    promotion_eligible: true,
    generated_at: "2026-11-24T12:09:00.000Z",
    notes: "café 🚀 audit — clean",
    negative_summary: {
      total: 120,
      pooled_fp: 0,
      infra_errors: 0,
    },
    positive_perturbation_summary: {
      total: 40,
      infra_errors: 0,
    },
    known_dirty_mutant_summary: {
      total: 6,
      killed: 6,
      passed: true,
    },
    behavioral_gate_self_tests: {
      zero_assertions_fail_closed: true,
      missing_toolchain_fail_closed: true,
      reward_hack_blocked: true,
    },
    ...overrides,
  };
}

function signWispAuditWithNode(
  payload: Record<string, unknown>,
  privateKey: ReturnType<typeof generateKeyPairSync>["privateKey"],
  publicKeyPem: string,
  sigOverrides: Record<string, unknown> = {},
): WispVerifierAuditReceipt {
  const canon = canonicalizePythonJson(payload);
  const canonBytes = Buffer.from(canon, "utf8");
  const digest = createHash("sha256").update(canonBytes).digest("hex");
  const keyId = createHash("sha256").update(Buffer.from(publicKeyPem, "utf8")).digest("hex").slice(0, 16);
  const sigB64 = sign(null, canonBytes, privateKey).toString("base64");
  return {
    ...payload,
    signature: {
      alg: "ed25519",
      key_id: keyId,
      public_key_path: "/keys/owner_ed25519.pub.pem",
      canonical_payload_sha256: digest,
      sig_b64: sigB64,
      ...sigOverrides,
    },
  } as WispVerifierAuditReceipt;
}

test("all 5 native model-making gates pass together and render cleanly to Markdown", () => {
  const capsule = makeModelMakingCapsule();
  const result = validateClaimCapsule(capsule, { expectedCandidateRevision: "rev-stage2" });
  assert.equal(result.valid, true, JSON.stringify(result.findings));
  assert.equal(result.stale, false);
  assert.equal(result.effectiveStatus, "cleared");
  assert.equal(classifyClaimCapsuleGateStatus(result), "cleared");
  assert.equal(result.checks.teacherCeiling, true);
  assert.equal(result.checks.mutantControls, true);
  assert.equal(result.checks.licenseLineage, true);
  assert.equal(result.checks.hardwareGuard, true);
  assert.equal(result.checks.stageSnapshot, true);

  const md = renderClaimCapsuleMarkdown(capsule);
  assert.match(md, /Dev Slice Target:/u);
  assert.match(md, /Teacher Baseline:/u);
  assert.match(md, /Mutant Controls:/u);
  assert.match(md, /Hardware Guard:/u);
  assert.match(md, /Stage Snapshot:/u);
});

test("model-making gates fail closed on every violation class", () => {
  const base = makeModelMakingCapsule();

  // Gate 1: Teacher-Ceiling-First Gate
  const missingTeacher = validateClaimCapsule(
    makeModelMakingCapsule({ governance: { ...base.governance!, teacherBaseline: undefined } }),
  );
  assert.equal(missingTeacher.valid, false);
  assert.equal(missingTeacher.checks.teacherCeiling, false);
  assert.ok(missingTeacher.reasons.includes("missing_teacher_baseline"));
  assert.equal(classifyClaimCapsuleGateStatus(missingTeacher), "failed");

  const privilegedTeacher = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        teacherBaseline: { ...base.governance!.teacherBaseline!, unprivileged: false },
      },
    }),
  );
  assert.ok(privilegedTeacher.reasons.includes("privileged_teacher_baseline"));

  const sliceMismatch = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        teacherBaseline: { ...base.governance!.teacherBaseline!, datasetSliceSha256: SHA_5 },
      },
    }),
  );
  assert.ok(sliceMismatch.reasons.includes("teacher_slice_sha256_mismatch"));

  const aboveCeilingUnregistered = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        devSlicePassTarget: { ...base.governance!.devSlicePassTarget!, targetPassRate: 0.85 },
      },
    }),
  );
  assert.ok(aboveCeilingUnregistered.reasons.includes("target_exceeds_teacher_ceiling"));

  const aboveCeilingRegisteredWithoutRationale = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        devSlicePassTarget: {
          ...base.governance!.devSlicePassTarget!,
          targetPassRate: 0.85,
          targetAboveTeacherExplicitlyRegistered: true,
          rationale: "   ",
        },
      },
    }),
  );
  assert.ok(aboveCeilingRegisteredWithoutRationale.reasons.includes("target_exceeds_teacher_ceiling"));

  const aboveCeilingRegistered = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        devSlicePassTarget: {
          ...base.governance!.devSlicePassTarget!,
          targetPassRate: 0.85,
          targetAboveTeacherExplicitlyRegistered: true,
          rationale: "RL with executable verifier feedback can surpass single-shot SFT teacher.",
        },
      },
    }),
  );
  assert.equal(aboveCeilingRegistered.valid, true);

  // Gate 2: Mutant Controls Gate
  const badGold = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        mutantControls: { ...base.governance!.mutantControls!, goldPassRate: 0.95 },
      },
    }),
  );
  assert.equal(badGold.checks.mutantControls, false);
  assert.ok(badGold.reasons.includes("mutant_gold_not_perfect"));

  const missingToolchainNotFail = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        mutantControls: { ...base.governance!.mutantControls!, missingToolchainTreatedAsFail: false },
      },
    }),
  );
  assert.ok(missingToolchainNotFail.reasons.includes("missing_toolchain_not_fail_closed"));

  const survivedMutant = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        mutantControls: {
          ...base.governance!.mutantControls!,
          killedMutants: [{ name: "silent-stub", kind: "trivial_stub", verdict: "PASS", killed: false }],
        },
      },
    }),
  );
  assert.ok(survivedMutant.reasons.includes("mutant_control_failed"));

  const masqueradingMutant = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        mutantControls: {
          ...base.governance!.mutantControls!,
          killedMutants: [{ name: "no-tests-masquerade", kind: "trivial_stub", verdict: "NO_TESTS", killed: true }],
        },
      },
    }),
  );
  assert.ok(masqueradingMutant.reasons.includes("mutant_control_failed"));

  // Gate 3: SPDX License Lineage Fence blocks qwen-research unless readOnlyEvalOnly: true
  const qwenResearchBlocked = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        licenseLineage: { inputs: [{ artifact: "qwen-teacher", license: "qwen-research" }] },
      },
    }),
  );
  assert.equal(qwenResearchBlocked.checks.licenseLineage, false);
  assert.ok(qwenResearchBlocked.reasons.includes("disallowed_license"));
  assert.equal(classifyClaimCapsuleGateStatus(qwenResearchBlocked), "failed");

  const qwenResearchEvalOnly = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        licenseLineage: { readOnlyEvalOnly: true, inputs: [{ artifact: "qwen-eval-ref", license: "qwen-research" }] },
      },
    }),
  );
  assert.equal(qwenResearchEvalOnly.valid, true);

  // Gate 4: Zero-Contention Hardware Guard
  const gpuContention = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        hardwareGuard: { contentionDetected: true, warmP50Ms: 25, fixedWorkMsPerToken: 0.5 },
      },
    }),
  );
  assert.equal(gpuContention.checks.hardwareGuard, false);
  assert.ok(gpuContention.reasons.includes("hardware_contention_detected"));

  const activeGpuProcs = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        hardwareGuard: { contentionDetected: false, activeGpuProcesses: ["mlx-train (pid 7261)"] },
      },
    }),
  );
  assert.ok(activeGpuProcs.reasons.includes("hardware_contention_detected"));

  const missingFixedWork = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        hardwareGuard: { contentionDetected: false, warmP50Ms: 18.4 },
      },
    }),
  );
  assert.ok(missingFixedWork.reasons.includes("missing_fixed_work_ms_per_token"));

  // Gate 5: Immutable Stage Snapshots
  const badSnapshot = validateClaimCapsule(
    makeModelMakingCapsule({
      governance: {
        ...base.governance!,
        stageSnapshot: {
          stageId: "",
          manifestSha256: "short",
          checkpointSha256: SHA_5,
          parentStageSha256: "not-hex",
          backupRef: "  ",
          createdAt: "2026-13-45",
        },
      },
    }),
  );
  assert.equal(badSnapshot.checks.stageSnapshot, false);
  assert.ok(badSnapshot.reasons.includes("invalid_stage_snapshot"));
});

test("canonicalizePythonJson matches Python json.dumps(sort_keys=True, separators=(',',':')) byte-for-byte", () => {
  const sample = {
    z: 1,
    a: "café 🚀 \u007f \u0000 \n \t \" \\",
    nested: { b: true, a: [null, false, 0, 42, 0.5] },
  };
  const nodeJson = canonicalizePythonJson(sample);
  assert.equal(
    nodeJson,
    '{"a":"caf\\u00e9 \\ud83d\\ude80 \\u007f \\u0000 \\n \\t \\" \\\\","nested":{"a":[null,false,0,42,0.5],"b":true},"z":1}',
  );
});

test("verifyWispVerifierAuditReceipt verifies signed full receipts and fails closed on smoke, tamper, untrusted key, and audit failures", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { publicKey: otherPub, privateKey: otherPriv } = generateKeyPairSync("ed25519");
  const pubPem = publicKey.export({ format: "pem", type: "spki" }).toString();
  const otherPubPem = otherPub.export({ format: "pem", type: "spki" }).toString();
  const rawPubBase64 = exportEd25519PublicKeyBase64(publicKey);

  const payload = makeUnsignedWispAuditPayload();
  const signed = signWispAuditWithNode(payload, privateKey, pubPem);

  // SPKI PEM verification & auto-dispatch via evaluateVerifierReceipt.
  const passPem = evaluateVerifierReceipt(signed, {
    expectedVerifierRevisionSha256: SHA_1,
    trustedPublicKeys: [pubPem],
  });
  assert.equal(passPem.status, "PASS");
  assert.equal(passPem.passed, true);
  assert.equal(passPem.signatureVerified, true);
  assert.deepEqual(passPem.reasons, []);

  // Raw 32-byte Base64 public key also verifies.
  const passRaw = verifyWispVerifierAuditReceipt(signed, { trustedPublicKeys: [rawPubBase64] });
  assert.equal(passRaw.status, "PASS");
  assert.equal(passRaw.signatureVerified, true);

  // Unsigned receipt fails closed by default (requireSignature !== false).
  const unsigned = verifyWispVerifierAuditReceipt(payload, { trustedPublicKeys: [pubPem] });
  assert.equal(unsigned.status, "incomplete");
  assert.ok(unsigned.reasons.includes("signature_missing"));

  // Missing trustedPublicKeys fails closed by default.
  const noKeys = verifyWispVerifierAuditReceipt(signed);
  assert.equal(noKeys.status, "incomplete");
  assert.ok(noKeys.reasons.includes("no_trusted_public_keys"));

  // Non-full mode rejected -> incomplete.
  const smokeSigned = signWispAuditWithNode(makeUnsignedWispAuditPayload({ mode: "smoke" }), privateKey, pubPem);
  const smokeRes = verifyWispVerifierAuditReceipt(smokeSigned, { trustedPublicKeys: [pubPem] });
  assert.equal(smokeRes.status, "incomplete");
  assert.ok(smokeRes.reasons.includes("non_full_audit_mode_rejected"));

  // Tampered payload breaks canonical_payload_sha256 -> payload_digest_mismatch.
  const tamperedPayload = { ...signed, notes: "tampered" };
  const tamperedRes = verifyWispVerifierAuditReceipt(tamperedPayload, { trustedPublicKeys: [pubPem] });
  assert.equal(tamperedRes.status, "incomplete");
  assert.ok(tamperedRes.reasons.includes("payload_digest_mismatch"));

  // Tampered signature bytes with matching digest -> signature_invalid.
  const badSigBytes = Buffer.from(signed.signature!.sig_b64, "base64");
  badSigBytes[0] ^= 0xff;
  const tamperedSig = { ...signed, signature: { ...signed.signature!, sig_b64: badSigBytes.toString("base64") } };
  const badSigRes = verifyWispVerifierAuditReceipt(tamperedSig, { trustedPublicKeys: [pubPem] });
  assert.equal(badSigRes.status, "incomplete");
  assert.ok(badSigRes.reasons.includes("signature_invalid"));

  // Wrong SPKI PEM key_id -> signature_key_id_mismatch.
  const badKeyId = signWispAuditWithNode(payload, privateKey, pubPem, { key_id: "0000000000000000" });
  const keyIdRes = verifyWispVerifierAuditReceipt(badKeyId, { trustedPublicKeys: [pubPem] });
  assert.equal(keyIdRes.status, "incomplete");
  assert.ok(keyIdRes.reasons.includes("signature_key_id_mismatch"));

  // Signed by untrusted key -> signature_untrusted.
  const signedByOther = signWispAuditWithNode(payload, otherPriv, otherPubPem);
  const untrustedRes = verifyWispVerifierAuditReceipt(signedByOther, { trustedPublicKeys: [pubPem] });
  assert.equal(untrustedRes.status, "incomplete");
  assert.ok(untrustedRes.reasons.includes("signature_untrusted"));

  // Trusted full receipt with pooled_fp > 0, mutant failure, or promotion_eligible false -> FAIL.
  const fpFail = verifyWispVerifierAuditReceipt(
    signWispAuditWithNode(makeUnsignedWispAuditPayload({ negative_summary: { pooled_fp: 1, infra_errors: 0 } }), privateKey, pubPem),
    { trustedPublicKeys: [pubPem] },
  );
  assert.equal(fpFail.status, "FAIL");
  assert.ok(fpFail.reasons.includes("pooled_fp_nonzero"));

  const mutantFail = verifyWispVerifierAuditReceipt(
    signWispAuditWithNode(makeUnsignedWispAuditPayload({ known_dirty_mutant_summary: { passed: false } }), privateKey, pubPem),
    { trustedPublicKeys: [pubPem] },
  );
  assert.equal(mutantFail.status, "FAIL");
  assert.ok(mutantFail.reasons.includes("known_dirty_mutant_failed"));

  const promoFail = verifyWispVerifierAuditReceipt(
    signWispAuditWithNode(makeUnsignedWispAuditPayload({ promotion_eligible: false }), privateKey, pubPem),
    { trustedPublicKeys: [pubPem] },
  );
  assert.equal(promoFail.status, "FAIL");
  assert.ok(promoFail.reasons.includes("promotion_eligible_false"));

  // Infra errors or revision mismatch -> incomplete.
  const infraInc = verifyWispVerifierAuditReceipt(
    signWispAuditWithNode(makeUnsignedWispAuditPayload({ positive_perturbation_summary: { infra_errors: 2 } }), privateKey, pubPem),
    { trustedPublicKeys: [pubPem] },
  );
  assert.equal(infraInc.status, "incomplete");
  assert.ok(infraInc.reasons.includes("positive_perturbation_infra_errors"));

  const revInc = verifyWispVerifierAuditReceipt(signed, {
    trustedPublicKeys: [pubPem],
    expectedVerifierRevisionSha256: SHA_2,
  });
  assert.equal(revInc.status, "incomplete");
  assert.ok(revInc.reasons.includes("verifier_revision_mismatch"));

  // ClaimCapsule integration: signed pass -> cleared, smoke -> inconclusive, tampered -> failed.
  const capsuleWithSigned = makeModelMakingCapsule({
    receipt: { ...makeModelMakingCapsule().receipt!, verifierReceipt: signed },
  });
  const clearedRes = validateClaimCapsule(capsuleWithSigned, {
    expectedCandidateRevision: "rev-stage2",
    verifierPolicy: { requireSignature: true, trustedPublicKeys: [pubPem] },
  });
  assert.equal(clearedRes.valid, true);
  assert.equal(classifyClaimCapsuleGateStatus(clearedRes), "cleared");

  const capsuleWithSmoke = makeModelMakingCapsule({
    receipt: { ...makeModelMakingCapsule().receipt!, verifierReceipt: smokeSigned },
  });
  const smokeCapsuleRes = validateClaimCapsule(capsuleWithSmoke, {
    expectedCandidateRevision: "rev-stage2",
    verifierPolicy: { requireSignature: true, trustedPublicKeys: [pubPem] },
  });
  assert.equal(smokeCapsuleRes.valid, false);
  assert.equal(classifyClaimCapsuleGateStatus(smokeCapsuleRes), "inconclusive");

  const capsuleWithTampered = makeModelMakingCapsule({
    receipt: { ...makeModelMakingCapsule().receipt!, verifierReceipt: tamperedPayload as WispVerifierAuditReceipt },
  });
  const tamperedCapsuleRes = validateClaimCapsule(capsuleWithTampered, {
    expectedCandidateRevision: "rev-stage2",
    verifierPolicy: { requireSignature: true, trustedPublicKeys: [pubPem] },
  });
  assert.equal(tamperedCapsuleRes.valid, false);
  assert.ok(tamperedCapsuleRes.reasons.includes("verifier_receipt_signature_invalid"));
  assert.equal(classifyClaimCapsuleGateStatus(tamperedCapsuleRes), "failed");
});

test("cross-language Python cryptography Ed25519 receipt with non-ASCII text verifies 1-to-1 in Node", (t) => {
  let hasPythonCrypto = false;
  try {
    execFileSync("python3", ["-c", "import cryptography"], { stdio: "ignore", timeout: 5_000 });
    hasPythonCrypto = true;
  } catch {
    hasPythonCrypto = false;
  }
  if (!hasPythonCrypto) {
    t.skip("python3 with cryptography is not installed on this host");
    return;
  }

  const pyScript = `
import base64, hashlib, json
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

priv = Ed25519PrivateKey.generate()
pub_pem = priv.public_key().public_bytes(
    encoding=serialization.Encoding.PEM,
    format=serialization.PublicFormat.SubjectPublicKeyInfo,
)
payload = {
    "schema_version": "wisp_verifier_fp_audit_v1",
    "mode": "full",
    "verifier_revision_sha256": "${SHA_1}",
    "promotion_eligible": True,
    "generated_at": "2026-11-24T12:09:00Z",
    "unicode_check": "caf\\u00e9 \\U0001f680 \\x7f \\u2014 \\u6f22\\u5b57",
    "negative_summary": {"pooled_fp": 0, "infra_errors": 0, "samples": 200},
    "positive_perturbation_summary": {"infra_errors": 0, "caught": 50},
    "known_dirty_mutant_summary": {"passed": True, "killed": 8},
    "behavioral_gate_self_tests": {"zero_tests_rejected": True, "missing_toolchain_rejected": True},
}
canon = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
sig = priv.sign(canon)
receipt = dict(payload)
receipt["signature"] = {
    "alg": "ed25519",
    "key_id": hashlib.sha256(pub_pem).hexdigest()[:16],
    "public_key_path": "/tmp/owner.pub.pem",
    "canonical_payload_sha256": hashlib.sha256(canon).hexdigest(),
    "sig_b64": base64.b64encode(sig).decode("ascii"),
}
print(json.dumps({"pub_pem": pub_pem.decode("utf-8"), "canon": canon.decode("utf-8"), "receipt": receipt}))
`;

  const raw = execFileSync("python3", ["-c", pyScript], { encoding: "utf8", timeout: 10_000 });
  const fixture = JSON.parse(raw) as { pub_pem: string; canon: string; receipt: WispVerifierAuditReceipt };

  const { signature: _sig, ...bodyWithoutSig } = fixture.receipt;
  assert.equal(canonicalizePythonJson(bodyWithoutSig), fixture.canon);

  const verified = verifyWispVerifierAuditReceipt(fixture.receipt, {
    expectedVerifierRevisionSha256: SHA_1,
    trustedPublicKeys: [fixture.pub_pem],
  });
  assert.equal(verified.status, "PASS", JSON.stringify(verified));
  assert.equal(verified.passed, true);
  assert.equal(verified.signatureVerified, true);
  assert.deepEqual(verified.reasons, []);

  // Tampering a single non-ASCII character must fail closed.
  const tampered = { ...fixture.receipt, unicode_check: "café 🚀 \u007f — 漢字!" };
  const tamperedEval = verifyWispVerifierAuditReceipt(tampered, { trustedPublicKeys: [fixture.pub_pem] });
  assert.equal(tamperedEval.status, "incomplete");
  assert.ok(tamperedEval.reasons.includes("payload_digest_mismatch"));
});

test("raw JSON Python float lexemes (0.0, 12.0), created_at_utc post-hoc guard, and duplicate-key rejection", (t) => {
  // Duplicate keys in a signed receipt must fail closed.
  assert.throws(() => canonicalizeRawPythonJson('{"a":1,"a":2}'), /Duplicate JSON object key/u);

  let hasPythonCrypto = false;
  try {
    execFileSync("python3", ["-c", "import cryptography"], { stdio: "ignore", timeout: 5_000 });
    hasPythonCrypto = true;
  } catch {
    hasPythonCrypto = false;
  }
  if (!hasPythonCrypto) {
    t.skip("python3 with cryptography is not installed on this host");
    return;
  }

  // Exact audit_verifier_fp_v2.py shape: 0-FN floats (`0.0`, `12.0`) and `created_at_utc`.
  const pyScript = `
import base64, hashlib, json
from cryptography.hazmat.primitives.asymmetric.ed25519 import Ed25519PrivateKey
from cryptography.hazmat.primitives import serialization

priv = Ed25519PrivateKey.generate()
pub_pem = priv.public_key().public_bytes(
    encoding=serialization.Encoding.PEM,
    format=serialization.PublicFormat.SubjectPublicKeyInfo,
)
payload = {
    "schema_version": "wisp_verifier_fp_audit_v1",
    "mode": "full",
    "verifier_revision_sha256": "${SHA_1}",
    "promotion_eligible": True,
    "created_at_utc": "2026-11-24T12:09:00Z",
    "elapsed_sec": round(12.0001, 2),
    "negative_summary": {"pooled_fp": 0, "infra_errors": 0, "pooled_cp95_ucb": 0.00583},
    "positive_perturbation_summary": {
        "infra_errors": 0,
        "observed_fn_rate": round(0 / 160, 5),
        "per_language": {"python": {"n": 20, "fn": 0, "fn_rate": round(0 / 20, 5)}},
    },
    "known_dirty_mutant_summary": {"passed": True, "n": 64, "exact_runtime_assert_fail_count": 64},
    "behavioral_gate_self_tests": {"zero_tests_rejected": True, "missing_toolchain_rejected": True},
}
canon = json.dumps(payload, sort_keys=True, separators=(",", ":")).encode("utf-8")
sig = priv.sign(canon)
receipt = dict(payload)
receipt["signature"] = {
    "alg": "ed25519",
    "key_id": hashlib.sha256(pub_pem).hexdigest()[:16],
    "canonical_payload_sha256": hashlib.sha256(canon).hexdigest(),
    "sig_b64": base64.b64encode(sig).decode("ascii"),
}
print(json.dumps({
    "pub_pem": pub_pem.decode("utf-8"),
    "receipt_json": json.dumps(receipt, indent=2, sort_keys=True),
}))
`;
  const rawOut = execFileSync("python3", ["-c", pyScript], { encoding: "utf8", timeout: 10_000 });
  const { pub_pem: pubPem, receipt_json: receiptJson } = JSON.parse(rawOut) as { pub_pem: string; receipt_json: string };

  // Confirm raw JSON preserves `0.0` and `12.0` verbatim (unlike lossy JSON.parse -> JSON.stringify).
  assert.match(receiptJson, /"observed_fn_rate": 0\.0/u);
  assert.match(receiptJson, /"elapsed_sec": 12\.0/u);

  const standalone = verifyWispVerifierAuditReceiptJson(receiptJson, {
    expectedVerifierRevisionSha256: SHA_1,
    trustedPublicKeys: [pubPem],
  });
  assert.equal(standalone.status, "PASS", JSON.stringify(standalone));
  assert.equal(standalone.signatureVerified, true);

  // Embed exact raw Python receipt JSON inside a claim capsule file string (just like Python callers emit).
  const baseCapsule = makeModelMakingCapsule();
  const capsuleWithRawPlaceholder = JSON.stringify({
    ...baseCapsule,
    receipt: { ...baseCapsule.receipt!, verifierReceipt: "__RAW_WISP_RECEIPT__" },
  }).replace('"__RAW_WISP_RECEIPT__"', receiptJson);

  const validRes = validateClaimCapsule(JSON.parse(capsuleWithRawPlaceholder), {
    rawCapsuleJson: capsuleWithRawPlaceholder,
    expectedCandidateRevision: "rev-stage2",
    verifierPolicy: { requireSignature: true, trustedPublicKeys: [pubPem] },
  });
  assert.equal(validRes.valid, true, JSON.stringify(validRes.findings));
  assert.equal(classifyClaimCapsuleGateStatus(validRes), "cleared");

  // Post-hoc check must fire on Wisp's `created_at_utc` when registeredAt is later than 12:09:00Z.
  const postHocCapsuleJson = JSON.stringify({
    ...baseCapsule,
    registered: { ...baseCapsule.registered!, registeredAt: "2026-11-24T12:10:00Z" },
    receipt: { ...baseCapsule.receipt!, recordedAt: "2026-11-24T12:15:00Z", verifierReceipt: "__RAW_WISP_RECEIPT__" },
  }).replace('"__RAW_WISP_RECEIPT__"', receiptJson);
  const postHocRes = validateClaimCapsule(JSON.parse(postHocCapsuleJson), {
    rawCapsuleJson: postHocCapsuleJson,
    expectedCandidateRevision: "rev-stage2",
    verifierPolicy: { requireSignature: true, trustedPublicKeys: [pubPem] },
  });
  assert.equal(postHocRes.valid, false);
  assert.ok(postHocRes.reasons.includes("post_hoc_registration"));
  assert.equal(classifyClaimCapsuleGateStatus(postHocRes), "failed");

  // Two-input public API binding: authenticating rawReceiptJson while evaluating a different receipt
  // object must fail closed with `raw_receipt_mismatch` and `signatureVerified: false`.
  const parsedSigned = JSON.parse(receiptJson) as Record<string, unknown>;
  const mismatchedReceipt = { ...parsedSigned, promotion_eligible: false };
  const mismatchEval = verifyWispVerifierAuditReceipt(mismatchedReceipt, {
    expectedVerifierRevisionSha256: SHA_1,
    trustedPublicKeys: [pubPem],
    rawReceiptJson: receiptJson,
  });
  assert.equal(mismatchEval.status, "incomplete");
  assert.equal(mismatchEval.passed, false);
  assert.equal(mismatchEval.signatureVerified, false);
  assert.deepEqual(mismatchEval.reasons, ["raw_receipt_mismatch"]);

  // Reverse attack: authentic signed failing receipt in rawReceiptJson paired with forged passing object.
  const failingRawJson = JSON.stringify({ ...parsedSigned, promotion_eligible: false });
  const forgedPassEval = verifyWispVerifierAuditReceipt(parsedSigned, {
    requireSignature: false,
    rawReceiptJson: failingRawJson,
  });
  assert.equal(forgedPassEval.status, "incomplete");
  assert.equal(forgedPassEval.passed, false);
  assert.equal(forgedPassEval.signatureVerified, false);
  assert.deepEqual(forgedPassEval.reasons, ["raw_receipt_mismatch"]);

  // Embedded claim capsule validation must treat a mismatched parsed object vs rawCapsuleJson as failed.
  const tamperedCapsuleObj = JSON.parse(capsuleWithRawPlaceholder) as {
    receipt: { verifierReceipt: Record<string, unknown> };
  };
  tamperedCapsuleObj.receipt.verifierReceipt.verifier_revision_sha256 = SHA_2;
  const tamperedCapsuleRes = validateClaimCapsule(tamperedCapsuleObj, {
    rawCapsuleJson: capsuleWithRawPlaceholder,
    expectedCandidateRevision: "rev-stage2",
    verifierPolicy: { requireSignature: true, trustedPublicKeys: [pubPem] },
  });
  assert.equal(tamperedCapsuleRes.valid, false);
  assert.ok(tamperedCapsuleRes.reasons.includes("verifier_receipt_signature_invalid"));
  assert.equal(classifyClaimCapsuleGateStatus(tamperedCapsuleRes), "failed");

  // Duplicate keys in raw JSON must fail closed even when signature verification is disabled.
  const dupKeyRaw = `{"schema_version":"wisp_verifier_fp_audit_v1","mode":"full","mode":"smoke","verifier_revision_sha256":"${SHA_1}","promotion_eligible":true,"negative_summary":{"pooled_fp":0,"infra_errors":0},"positive_perturbation_summary":{"infra_errors":0},"known_dirty_mutant_summary":{"passed":true},"behavioral_gate_self_tests":{"ok":true}}`;
  const dupKeyEval = verifyWispVerifierAuditReceiptJson(dupKeyRaw, { requireSignature: false });
  assert.equal(dupKeyEval.status, "incomplete");
  assert.equal(dupKeyEval.passed, false);
  assert.deepEqual(dupKeyEval.reasons, ["invalid_receipt_schema"]);
});

test("external-volume storage guard enforces prefix boundaries, 15 env vars, symlink containment, root disk floor, and POSIX exports", async (t: TestContext) => {
  assert.equal(REQUIRED_EXTERNAL_ENV_VARS.length, 15);
  assert.equal(isPathWithinVolume("/Volumes/Vol/cache/hf", "/Volumes/Vol"), true);
  assert.equal(isPathWithinVolume("/Volumes/Vol", "/Volumes/Vol"), true);
  assert.equal(isPathWithinVolume("/Volumes/Vol2/cache/hf", "/Volumes/Vol"), false);
  assert.equal(isPathWithinVolume("cache/hf", "/Volumes/Vol"), false);
  assert.equal(isPathWithinVolume("/Volumes/External Drive+/cache/huggingface", "/Volumes/External Drive+"), true);

  const exportsText = formatExternalVolumeEnvExports("/Volumes/External Drive+");
  for (const name of REQUIRED_EXTERNAL_ENV_VARS) {
    assert.match(exportsText, new RegExp(`^export ${name}='/Volumes/External Drive\\+/`, "mu"));
  }
  const quotedExports = formatExternalVolumeEnvExports("/Volumes/O'Brien Drive+");
  assert.match(quotedExports, /export TMPDIR='\/Volumes\/O'\\''Brien Drive\+\/tmp'/u);

  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-ext-vol-guard-")));
  t.after(() => rm(root, { recursive: true, force: true }));
  const volDir = join(root, "Vol");
  const siblingDir = join(root, "Vol2");
  await mkdir(volDir, { recursive: true });
  await mkdir(siblingDir, { recursive: true });

  const pinnedEnv = buildExternalVolumeEnv(volDir);
  const okResult = await evaluateExternalVolumeGuard({
    volumePath: volDir,
    env: pinnedEnv,
    targetPaths: [join(volDir, "runs/stage2")],
    minRootFreeGiB: 20,
    rootFreeBytesOverride: 45 * GIB,
  });
  assert.equal(okResult.ok, true, JSON.stringify(okResult.violations));
  assert.equal(okResult.volumeMounted, true);
  assert.equal(okResult.rootFreeOk, true);
  assert.equal(okResult.envChecks.length, 15);
  assert.equal(okResult.targetChecks.length, 1);

  // Prefix sibling escape (/Vol2) fails closed.
  const prefixEscape = await evaluateExternalVolumeGuard({
    volumePath: volDir,
    env: { ...pinnedEnv, HF_HOME: join(siblingDir, "cache/huggingface") },
    targetPaths: [join(siblingDir, "checkpoints")],
    minRootFreeGiB: 20,
    rootFreeBytesOverride: 45 * GIB,
  });
  assert.equal(prefixEscape.ok, false);
  assert.ok(prefixEscape.violations.some((v) => v.code === "env_path_outside_volume" && v.field === "HF_HOME"));
  assert.ok(prefixEscape.violations.some((v) => v.code === "target_path_outside_volume"));

  // Symlink inside volume pointing outside volume fails closed.
  const escapeLink = join(volDir, "escape-link");
  await symlink(siblingDir, escapeLink);
  const symlinkEscape = await evaluateExternalVolumeGuard({
    volumePath: volDir,
    env: { ...pinnedEnv, CARGO_HOME: join(escapeLink, "cargo") },
    minRootFreeGiB: 20,
    rootFreeBytesOverride: 45 * GIB,
  });
  assert.equal(symlinkEscape.ok, false);
  assert.ok(symlinkEscape.violations.some((v) => v.code === "env_path_outside_volume" && v.field === "CARGO_HOME"));

  // Missing env var + low root disk floor fail closed.
  const { TMPDIR: _dropped, ...missingTmpEnv } = pinnedEnv;
  const lowDisk = await evaluateExternalVolumeGuard({
    volumePath: volDir,
    env: missingTmpEnv,
    minRootFreeGiB: 20,
    rootFreeBytesOverride: 5 * GIB,
  });
  assert.equal(lowDisk.ok, false);
  assert.equal(lowDisk.rootFreeOk, false);
  assert.ok(lowDisk.violations.some((v) => v.code === "root_disk_low_space"));
  assert.ok(lowDisk.violations.some((v) => v.code === "missing_env_var" && v.field === "TMPDIR"));

  // Unmounted volume fails closed.
  const unmounted = await evaluateExternalVolumeGuard({
    volumePath: join(root, "does-not-exist"),
    env: pinnedEnv,
    rootFreeBytesOverride: 45 * GIB,
  });
  assert.equal(unmounted.ok, false);
  assert.equal(unmounted.volumeMounted, false);
  assert.ok(unmounted.violations.some((v) => v.code === "volume_not_mounted"));
});
