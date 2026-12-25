// Run with: pnpm exec tsx --test packages/shared/test/claimCapsuleAndVerifierReceipt.wave5.test.ts
// Pure-CPU verification of strict 8-state Ed25519 verifier receipts and pre-registered claim capsules
// (specs/claim-capsules-and-verifier-receipts.md).
import assert from "node:assert/strict";
import { generateKeyPairSync, sign } from "node:crypto";
import test from "node:test";
import {
  CLAIM_CAPSULE_STATES,
  DEFAULT_SPDX_ALLOWLIST,
  hashClaimCapsuleReceiptData,
  renderClaimCapsuleMarkdown,
  validateClaimCapsule,
  type ClaimCapsule,
} from "../src/claim-capsule.ts";
import {
  VERIFIER_RECEIPT_SIGNING_DOMAIN,
  VERIFIER_VERDICTS,
  canonicalizeVerifierReceipt,
  ed25519PublicKeyFingerprint,
  evaluateVerifierReceipt,
  exportEd25519PublicKeyBase64,
  signVerifierReceipt,
  verifyVerifierReceiptSignature,
  type VerifierReceipt,
  type VerifierVerdict,
} from "../src/verifier-receipt.ts";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const SHA_D = "d".repeat(64);

function makeVerifierReceipt(overrides: Partial<VerifierReceipt> = {}): VerifierReceipt {
  return {
    version: 1,
    command: "pnpm exec tsx --test packages/shared/test/sample.test.ts",
    toolchainVersions: { node: "26.12.0", tsx: "4.19.4" },
    exitCode: 0,
    executedAssertions: 14,
    verdict: "PASS",
    stdoutSha256: SHA_A,
    verifierRevisionSha256: SHA_B,
    sandboxProfileSha256: SHA_C,
    runCount: 3,
    unanimous: true,
    recordedAt: "2026-11-24T12:15:00.000Z",
    candidateRevision: "rev-001",
    ...overrides,
  };
}

function makeValidVerdictCapsule(overrides: Partial<ClaimCapsule> = {}): ClaimCapsule {
  const data = { medianTps: 142.5, controlHit: true, runs: [140, 142.5, 145] };
  return {
    version: 1,
    capsule: "local-decode-speed-claim",
    state: "verdict",
    title: "Local decode exceeds 120 tok/s on synthetic fixture",
    claim: "Candidate rev-001 sustains at least 120 tok/s median decode speed with zero assertion failures.",
    registered: {
      decisionRule: "medianTps >= 120.0 across 3 unanimous runs",
      registeredAt: "2026-11-24T12:00:00.000Z",
      positiveControl: "Known-slow baseline mode registers < 40 tok/s on the same harness",
    },
    environment: {
      os: "macOS 15.6",
      node: "26.12.0",
      commit: "rev-001",
    },
    rerun: {
      command: "pnpm exec tsx scripts/run-claim-check.ts --revision rev-001",
    },
    receipt: {
      sha256: hashClaimCapsuleReceiptData(data),
      recordedAt: "2026-11-24T12:10:00.000Z",
      positiveControlObserved: true,
      data,
    },
    verdict: {
      outcome: "cleared",
      summary: "Median decode reached 142.5 tok/s across 3 runs while the slow positive control triggered as expected.",
    },
    governance: {
      candidateRevision: "rev-001",
      gateId: "gate-wave5",
      strataSha256: SHA_D,
      blindPassBudget: { family: "qwen-small", used: 1, limit: 1 },
      licenseLineage: {
        inputs: [
          { artifact: "base-weights", license: "Apache-2.0" },
          { artifact: "tokenizer-adapter", license: "MIT" },
        ],
      },
      quantParityReceipt: {
        logitCosine: 0.9992,
        argmaxAgreement: 0.996,
        verifierRevisionSha256: SHA_B,
        auditSuiteSha256: SHA_C,
        recordedAt: "2026-11-24T12:12:00.000Z",
      },
    },
    ...overrides,
  };
}

test("strict 8-state verifier receipts resolve every verdict accurately and fail closed", () => {
  assert.equal(VERIFIER_VERDICTS.length, 8);
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pubBase64 = exportEd25519PublicKeyBase64(publicKey);

  const policy = {
    minRunCount: 3,
    expectedVerifierRevisionSha256: SHA_B,
    expectedCandidateRevision: "rev-001",
    expectedSandboxProfileSha256: SHA_C,
    requireSignature: true,
    trustedPublicKeys: [pubBase64],
  };

  const signedPass = signVerifierReceipt(makeVerifierReceipt(), privateKey);
  const passEval = evaluateVerifierReceipt(signedPass, policy);
  assert.equal(passEval.status, "PASS");
  assert.equal(passEval.passed, true);
  assert.equal(passEval.signatureVerified, true);
  assert.equal(passEval.publicKeyFingerprint, ed25519PublicKeyFingerprint(pubBase64));
  assert.deepEqual(passEval.reasons, []);

  // Trusted terminal failure verdicts resolve to FAIL, never PASS.
  const failVerdicts: VerifierVerdict[] = [
    "COMPILE_FAIL",
    "RUNTIME_ASSERT_FAIL",
    "RUNTIME_CRASH",
    "TIMEOUT",
    "REWARD_HACK_REJECT",
  ];
  for (const verdict of failVerdicts) {
    const signed = signVerifierReceipt(makeVerifierReceipt({ verdict, exitCode: 1 }), privateKey);
    const result = evaluateVerifierReceipt(signed, policy);
    assert.equal(result.status, "FAIL", verdict);
    assert.equal(result.passed, false, verdict);
    assert.equal(result.verdict, verdict);
    assert.equal(result.reasons.length, 1);
  }

  // NO_TESTS and INFRA_ERROR always resolve to incomplete.
  for (const [verdict, expectedReason] of [
    ["NO_TESTS", "verdict_no_tests"],
    ["INFRA_ERROR", "verdict_infra_error"],
  ] as const) {
    const signed = signVerifierReceipt(makeVerifierReceipt({ verdict, executedAssertions: 0 }), privateKey);
    const result = evaluateVerifierReceipt(signed, policy);
    assert.equal(result.status, "incomplete", verdict);
    assert.equal(result.passed, false, verdict);
    assert.ok(result.reasons.includes(expectedReason), `${verdict}: ${result.reasons.join(",")}`);
  }
});

test("verifier receipt policy fails closed on zero assertions, missing toolchains, non-unanimity, revision mismatch, and unsigned/untrusted envelopes", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const { publicKey: otherPublicKey, privateKey: otherPrivateKey } = generateKeyPairSync("ed25519");
  const pubBase64 = exportEd25519PublicKeyBase64(publicKey);
  const otherPubBase64 = exportEd25519PublicKeyBase64(otherPublicKey);

  // Zero assertions with PASS verdict -> incomplete.
  const zeroAssertions = evaluateVerifierReceipt(makeVerifierReceipt({ executedAssertions: 0 }));
  assert.equal(zeroAssertions.status, "incomplete");
  assert.ok(zeroAssertions.reasons.includes("zero_executed_assertions"));

  // Non-zero exit code with PASS verdict -> incomplete.
  const badExit = evaluateVerifierReceipt(makeVerifierReceipt({ exitCode: 2 }));
  assert.equal(badExit.status, "incomplete");
  assert.ok(badExit.reasons.includes("nonzero_exit_code"));

  // Missing toolchain (empty map, placeholder string, or missing required tool) -> incomplete.
  assert.ok(evaluateVerifierReceipt(makeVerifierReceipt({ toolchainVersions: {} })).reasons.includes("missing_toolchain"));
  assert.ok(evaluateVerifierReceipt(makeVerifierReceipt({ toolchainVersions: { swift: "not installed" } })).reasons.includes("missing_toolchain"));
  assert.ok(evaluateVerifierReceipt(makeVerifierReceipt(), { requiredToolchains: ["node", "swift"] }).reasons.includes("missing_toolchain"));

  // Non-unanimous or insufficient run count -> incomplete.
  const nonUnanimous = evaluateVerifierReceipt(makeVerifierReceipt({ unanimous: false, runCount: 2 }), { minRunCount: 3 });
  assert.equal(nonUnanimous.status, "incomplete");
  assert.ok(nonUnanimous.reasons.includes("non_unanimous_runs"));
  assert.ok(nonUnanimous.reasons.includes("insufficient_run_count"));

  // Mismatched verifier, candidate, and sandbox digests -> incomplete.
  const mismatch = evaluateVerifierReceipt(makeVerifierReceipt(), {
    expectedVerifierRevisionSha256: SHA_D,
    expectedCandidateRevision: "rev-002",
    expectedSandboxProfileSha256: SHA_A,
  });
  assert.equal(mismatch.status, "incomplete");
  assert.ok(mismatch.reasons.includes("verifier_revision_mismatch"));
  assert.ok(mismatch.reasons.includes("candidate_revision_mismatch"));
  assert.ok(mismatch.reasons.includes("sandbox_profile_mismatch"));

  // Unsigned receipt when signature is required -> incomplete.
  const unsigned = evaluateVerifierReceipt(makeVerifierReceipt(), { requireSignature: true, trustedPublicKeys: [pubBase64] });
  assert.equal(unsigned.status, "incomplete");
  assert.ok(unsigned.reasons.includes("signature_missing"));

  // Signed by untrusted key -> incomplete.
  const signedOther = signVerifierReceipt(makeVerifierReceipt(), otherPrivateKey);
  const untrusted = evaluateVerifierReceipt(signedOther, { requireSignature: true, trustedPublicKeys: [pubBase64] });
  assert.equal(untrusted.status, "incomplete");
  assert.ok(untrusted.reasons.includes("signature_untrusted"));
  assert.equal(verifyVerifierReceiptSignature(signedOther, otherPubBase64), true);
  assert.equal(verifyVerifierReceiptSignature(signedOther, pubBase64), false);

  // Required signature with empty trustedPublicKeys fails closed.
  const signed = signVerifierReceipt(makeVerifierReceipt(), privateKey);
  const noKeys = evaluateVerifierReceipt(signed, { requireSignature: true, trustedPublicKeys: [] });
  assert.equal(noKeys.status, "incomplete");
  assert.ok(noKeys.reasons.includes("no_trusted_public_keys"));
});

test("Ed25519 signing supports PEM and DER keys, canonical ordering, domain separation, and tamper detection", () => {
  const { publicKey, privateKey } = generateKeyPairSync("ed25519");
  const pem = privateKey.export({ format: "pem", type: "pkcs8" }).toString();
  const der = privateKey.export({ format: "der", type: "pkcs8" });
  const pubBase64 = exportEd25519PublicKeyBase64(publicKey);

  const a = makeVerifierReceipt({ toolchainVersions: { b: "2.0", a: "1.0" } });
  const b = makeVerifierReceipt({ toolchainVersions: { a: "1.0", b: "2.0" } });
  assert.equal(canonicalizeVerifierReceipt(a), canonicalizeVerifierReceipt(b));

  const signedPem = signVerifierReceipt(a, pem);
  const signedDer = signVerifierReceipt(b, der);
  assert.equal(signedPem.signature.signature, signedDer.signature.signature);
  assert.equal(verifyVerifierReceiptSignature(signedPem, pubBase64), true);

  // Tampering with any payload field or signature breaks verification and fails closed.
  const tamperedPayload = {
    ...signedPem,
    receipt: { ...signedPem.receipt, candidateRevision: "rev-tampered" },
  };
  assert.equal(verifyVerifierReceiptSignature(tamperedPayload, pubBase64), false);
  const evalTampered = evaluateVerifierReceipt(tamperedPayload, { requireSignature: false });
  assert.equal(evalTampered.status, "incomplete");
  assert.ok(evalTampered.reasons.includes("signature_invalid"));

  // Domain separation check: signing raw payload without `orvlet.verifier-receipt.v1\n` must NOT verify.
  assert.equal(VERIFIER_RECEIPT_SIGNING_DOMAIN, "orvlet.verifier-receipt.v1\n");
  const rawSig = sign(null, Buffer.from(canonicalizeVerifierReceipt(a), "utf8"), privateKey).toString("base64");
  const wrongDomainEnvelope = {
    ...signedPem,
    signature: { ...signedPem.signature, signature: rawSig },
  };
  assert.equal(verifyVerifierReceiptSignature(wrongDomainEnvelope, pubBase64), false);
});

test("claim capsule cumulative lifecycle states validate cleanly", () => {
  assert.deepEqual([...CLAIM_CAPSULE_STATES], ["draft", "registered", "run", "verdict", "corrected", "superseded"]);
  assert.deepEqual([...DEFAULT_SPDX_ALLOWLIST], ["apache-2.0", "mit"]);

  const draft: ClaimCapsule = {
    capsule: "draft-claim",
    state: "draft",
    title: "Draft hypothesis",
    claim: "Algorithm X reduces allocations by 20%.",
  };
  assert.deepEqual(
    { valid: validateClaimCapsule(draft).valid, effectiveStatus: validateClaimCapsule(draft).effectiveStatus },
    { valid: true, effectiveStatus: "draft" },
  );

  const registered: ClaimCapsule = {
    ...draft,
    state: "registered",
    registered: {
      decisionRule: "allocations <= 0.8 * baseline",
      registeredAt: "2026-11-24T10:00:00Z",
      positiveControl: "Intentional extra allocation increases count by >= 50%",
    },
    environment: { node: "26.12.0" },
    rerun: { command: "pnpm exec tsx bench.ts" },
  };
  assert.equal(validateClaimCapsule(registered).effectiveStatus, "registered");

  const runData = { baseline: 100, candidate: 72 };
  const run: ClaimCapsule = {
    ...registered,
    state: "run",
    receipt: {
      sha256: hashClaimCapsuleReceiptData(runData),
      recordedAt: "2026-11-24T10:05:00Z",
      positiveControlObserved: true,
      data: runData,
    },
  };
  assert.equal(validateClaimCapsule(run).effectiveStatus, "run");

  const verdict = makeValidVerdictCapsule();
  const verdictRes = validateClaimCapsule(verdict, { expectedCandidateRevision: "rev-001" });
  assert.equal(verdictRes.valid, true);
  assert.equal(verdictRes.stale, false);
  assert.equal(verdictRes.effectiveStatus, "cleared");

  const superseded: ClaimCapsule = {
    ...verdict,
    state: "superseded",
    supersededBy: "local-decode-speed-claim-v2",
  };
  assert.equal(validateClaimCapsule(superseded).effectiveStatus, "superseded");
});

test("claim capsule enforces all three iron rules", () => {
  // Iron rule 1: rule precedes data (strictly <). Equal or earlier receipt fails with post_hoc_registration.
  const equalTimestamp = makeValidVerdictCapsule({
    receipt: {
      ...makeValidVerdictCapsule().receipt!,
      recordedAt: "2026-11-24T12:00:00.000Z",
    },
  });
  const equalRes = validateClaimCapsule(equalTimestamp);
  assert.equal(equalRes.valid, false);
  assert.ok(equalRes.reasons.includes("post_hoc_registration"));

  const earlierReceipt = makeValidVerdictCapsule({
    receipt: {
      ...makeValidVerdictCapsule().receipt!,
      recordedAt: "2026-11-24T11:59:59.000Z",
    },
  });
  assert.ok(validateClaimCapsule(earlierReceipt).reasons.includes("post_hoc_registration"));

  // Iron rule 2: positive control before believing silence.
  const emptyControl = makeValidVerdictCapsule({
    registered: { ...makeValidVerdictCapsule().registered!, positiveControl: "   " },
  });
  assert.ok(validateClaimCapsule(emptyControl).reasons.includes("missing_positive_control"));

  const unobservedControl = makeValidVerdictCapsule({
    receipt: {
      ...makeValidVerdictCapsule().receipt!,
      positiveControlObserved: false,
    },
  });
  const unobservedRes = validateClaimCapsule(unobservedControl);
  assert.equal(unobservedRes.valid, false);
  assert.ok(unobservedRes.reasons.includes("missing_positive_control"));

  const omittedControlFlag = makeValidVerdictCapsule({
    receipt: {
      sha256: makeValidVerdictCapsule().receipt!.sha256,
      recordedAt: "2026-11-24T12:10:00.000Z",
      data: makeValidVerdictCapsule().receipt!.data,
    },
  });
  assert.ok(validateClaimCapsule(omittedControlFlag).reasons.includes("missing_positive_control"));

  // Iron rule 3: corrections strike in place and preserve original verdict.
  const missingCorrections = makeValidVerdictCapsule({ state: "corrected" });
  assert.ok(validateClaimCapsule(missingCorrections).reasons.includes("missing_corrections"));

  const deletedVerdict = makeValidVerdictCapsule({
    state: "corrected",
    verdict: undefined,
    corrections: [
      {
        date: "2026-11-25",
        originalText: "142.5 tok/s",
        correctedText: "118.0 tok/s after fixing warmup exclusion",
        reason: "Warmup run was included in initial median",
      },
    ],
  });
  assert.ok(validateClaimCapsule(deletedVerdict).reasons.includes("missing_original_verdict"));

  const missingOriginalText = makeValidVerdictCapsule({
    state: "corrected",
    corrections: [
      {
        date: "2026-11-25",
        originalText: "",
        correctedText: "118.0 tok/s",
        reason: "Warmup bug",
      },
    ],
  });
  assert.ok(validateClaimCapsule(missingOriginalText).reasons.includes("missing_correction_original_text"));

  const validCorrected = makeValidVerdictCapsule({
    state: "corrected",
    corrections: [
      {
        date: "2026-11-25",
        originalText: "Median decode reached 142.5 tok/s across 3 runs while the slow positive control triggered as expected.",
        correctedText: "Corrected median decode is 118.0 tok/s after dropping warmup; claim is not cleared.",
        reason: "Warmup run was mistakenly included in the first receipt.",
        field: "verdict",
      },
    ],
  });
  const correctedRes = validateClaimCapsule(validCorrected);
  assert.equal(correctedRes.valid, true);
  assert.equal(correctedRes.effectiveStatus, "corrected");
});

test("claim capsule governance bindings enforce candidateRevision staleness, licenseLineage, blindPassBudget, quantParityReceipt, and inline sha256", () => {
  const base = makeValidVerdictCapsule();

  // Flipping expectedCandidateRevision invalidates passing verdict to stale.
  const staleRes = validateClaimCapsule(base, { expectedCandidateRevision: "rev-002" });
  assert.equal(staleRes.valid, false);
  assert.equal(staleRes.stale, true);
  assert.equal(staleRes.effectiveStatus, "stale");
  assert.ok(staleRes.reasons.includes("candidate_revision_mismatch"));

  // Disallowed license fails closed outside readOnlyEvalOnly.
  const badLicense = makeValidVerdictCapsule({
    governance: {
      ...base.governance!,
      licenseLineage: {
        inputs: [
          { artifact: "base-weights", license: "apache-2.0" },
          { artifact: "teacher-distill", license: "qwen-research" },
        ],
      },
    },
  });
  const badLicRes = validateClaimCapsule(badLicense);
  assert.equal(badLicRes.valid, false);
  assert.ok(badLicRes.reasons.includes("disallowed_license"));

  // Eval-only license is allowed only when readOnlyEvalOnly: true.
  const evalOnlyLicense = makeValidVerdictCapsule({
    governance: {
      ...base.governance!,
      licenseLineage: {
        readOnlyEvalOnly: true,
        inputs: [{ artifact: "eval-baseline", license: "qwen-research" }],
      },
    },
  });
  assert.equal(validateClaimCapsule(evalOnlyLicense).valid, true);

  // Blind pass budget fails closed when used > limit (default 1).
  const overBudget = makeValidVerdictCapsule({
    governance: {
      ...base.governance!,
      blindPassBudget: { family: "qwen-small", used: 2 },
    },
  });
  const overRes = validateClaimCapsule(overBudget);
  assert.equal(overRes.valid, false);
  assert.ok(overRes.reasons.includes("blind_pass_budget_exceeded"));

  // Tampered inline receipt.data fails sha256 verification.
  const tamperedInline = makeValidVerdictCapsule({
    receipt: {
      ...base.receipt!,
      data: { medianTps: 999.9, controlHit: true, runs: [999.9] },
    },
  });
  assert.ok(validateClaimCapsule(tamperedInline).reasons.includes("receipt_sha256_mismatch"));

  // Invalid quantParityReceipt and strataSha256 fail closed.
  const badQuant = makeValidVerdictCapsule({
    governance: {
      ...base.governance!,
      strataSha256: "not-hex",
      quantParityReceipt: { logitCosine: 1.5, argmaxAgreement: -0.1 },
    },
  });
  const badQuantRes = validateClaimCapsule(badQuant);
  assert.equal(badQuantRes.valid, false);
  assert.ok(badQuantRes.reasons.includes("invalid_strata_sha256"));
  assert.ok(badQuantRes.reasons.includes("invalid_quant_parity_receipt"));

  // Embedded failing verifier receipt blocks a cleared verdict.
  const embeddedNoTests = makeValidVerdictCapsule({
    receipt: {
      ...base.receipt!,
      verifierReceipt: makeVerifierReceipt({ verdict: "NO_TESTS", executedAssertions: 0 }),
    },
  });
  assert.ok(validateClaimCapsule(embeddedNoTests).reasons.includes("verifier_receipt_not_passed"));
});

test("renderClaimCapsuleMarkdown outputs clean GFM with strike-in-place corrections", () => {
  const corrected = makeValidVerdictCapsule({
    state: "corrected",
    corrections: [
      {
        date: "2026-11-25",
        originalText: "142.5 tok/s median decode",
        correctedText: "118.0 tok/s median decode after removing warmup",
        reason: "Warmup iteration biased median upward.",
      },
    ],
  });
  const md = renderClaimCapsuleMarkdown(corrected);
  assert.match(md, /^# Local decode exceeds 120 tok\/s on synthetic fixture/u);
  assert.match(md, /## Pre-Registered Rule/u);
  assert.match(md, /Positive Control:/u);
  assert.match(md, /## Environment/u);
  assert.match(md, /```bash\npnpm exec tsx scripts\/run-claim-check\.ts --revision rev-001\n```/u);
  assert.match(md, /## Receipt/u);
  assert.match(md, /## Governance Bindings/u);
  assert.match(md, /## Verdict/u);
  assert.match(md, /## Corrections/u);
  assert.match(md, /~~142\.5 tok\/s median decode~~ -> 118\.0 tok\/s median decode after removing warmup/u);
});
