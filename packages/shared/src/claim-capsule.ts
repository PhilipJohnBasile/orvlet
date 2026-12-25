/**
 * Pre-registered claim capsules (specs/claim-capsules-and-verifier-receipts.md).
 * Enforces cumulative lifecycle rules, the three iron laws (rule precedes data, positive control
 * before believing silence, strike-in-place corrections), inline receipt SHA-256 verification, and
 * optional RFC-V02 section 4 governance bindings. Uses Node built-ins (`node:crypto`) only.
 */
import { createHash } from "node:crypto";
import {
  validateRetrievalGate,
  type RetrievalGateEvidence,
} from "./anti-goodhart-retrieval.js";
import {
  VERIFIER_SIGNATURE_HARD_FAIL_REASONS,
  classifyClaimCapsuleGateStatus,
  computeClaimCapsuleChecks,
  validateModelMakingGates,
} from "./claim-capsule-model-gates.js";
import { renderClaimCapsuleMarkdown } from "./claim-capsule-render.js";
import {
  CLAIM_CAPSULE_STATES,
  CLAIM_VERDICT_OUTCOMES,
  DEFAULT_SPDX_ALLOWLIST,
  type ClaimCapsuleEffectiveStatus,
  type ClaimCapsuleState,
  type ClaimCapsuleValidationFinding,
  type ClaimCapsuleValidationOptions,
  type ClaimCapsuleValidationResult,
  type ClaimVerdictOutcome,
} from "./claim-capsule-types.js";
import { evaluateVerifierReceipt, extractRawJsonSubtree } from "./verifier-receipt.js";

export {
  BENCHMARK_LOOKUP_FAILURE_MODE_SLUG,
  MIN_BLIND_HOLDOUT_POST_CUTOFF_CASES,
  MIN_BLIND_HOLDOUT_UNSEEN_REPOS,
  pairedBootstrapLowerBound,
  scanRankerSourceForBenchmarkLookup,
  type BenchmarkLookupMatch,
} from "./anti-goodhart-retrieval.js";
export { classifyClaimCapsuleGateStatus, renderClaimCapsuleMarkdown };
export * from "./claim-capsule-types.js";

const CAPSULE_ID_PATTERN = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SHA256_HEX = /^[0-9a-f]{64}$/u;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]00:00)$/u;
const ISO_DATE_OR_UTC = /^\d{4}-\d{2}-\d{2}(?:T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]00:00))?$/u;

const STATE_LEVEL: Record<ClaimCapsuleState, number> = {
  draft: 0,
  registered: 1,
  run: 2,
  verdict: 3,
  corrected: 4,
  superseded: 4,
};

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return false;
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) return false;
  return new Date(epoch).toISOString().slice(0, 10) === value.slice(0, 10);
}

function isValidIsoDateOrUtc(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_DATE_OR_UTC.test(value)) return false;
  const epoch = Date.parse(value.length === 10 ? `${value}T00:00:00Z` : value);
  if (!Number.isFinite(epoch)) return false;
  return new Date(epoch).toISOString().slice(0, 10) === value.slice(0, 10);
}

/** Deterministic canonical JSON with sorted object keys at every nesting level. */
export function canonicalizeCapsuleData(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((entry) => canonicalizeCapsuleData(entry === undefined ? null : entry)).join(",")}]`;
  if (isRecord(value)) {
    const entries = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalizeCapsuleData(value[key])}`);
    return `{${entries.join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/** Computes the lowercase SHA-256 hex digest of canonicalized inline receipt data. */
export function hashClaimCapsuleReceiptData(data: unknown): string {
  return createHash("sha256").update(canonicalizeCapsuleData(data), "utf8").digest("hex");
}

function verifyInlineReceiptDigest(expectedSha256: string, data: unknown): boolean {
  if (hashClaimCapsuleReceiptData(data) === expectedSha256) return true;
  if (typeof data === "string") {
    return createHash("sha256").update(data, "utf8").digest("hex") === expectedSha256;
  }
  return false;
}

function extractVerifierRecordedAt(verifierReceipt: unknown): string | undefined {
  if (!isRecord(verifierReceipt)) return undefined;
  if (isRecord(verifierReceipt.receipt) && typeof verifierReceipt.receipt.recordedAt === "string") {
    return verifierReceipt.receipt.recordedAt;
  }
  for (const key of ["recordedAt", "recorded_at", "generated_at", "created_at", "created_at_utc"] as const) {
    if (typeof verifierReceipt[key] === "string") return verifierReceipt[key];
  }
  return undefined;
}

type AddFinding = (code: string, message: string, field?: string) => void;

interface IndexedReceiptEntry {
  readonly value: unknown;
  readonly prefix: string;
  readonly path: readonly (string | number)[];
}

function validateReceipts(
  rawReceipts: readonly IndexedReceiptEntry[],
  registeredEpoch: number | null,
  verdictOutcome: ClaimVerdictOutcome | null,
  options: ClaimCapsuleValidationOptions,
  add: AddFinding,
): { positiveControlPassed: boolean } {
  let sawObserved = false;
  let sawExplicitFalse = false;
  let sawVerifierReceipt = false;
  rawReceipts.forEach(({ value: raw, prefix, path }) => {
    if (!isRecord(raw)) {
      add("invalid_receipt", `${prefix} must be an object.`, prefix);
      return;
    }
    const sha = typeof raw.sha256 === "string" ? raw.sha256 : "";
    if (!SHA256_HEX.test(sha)) add("invalid_receipt_sha256", `${prefix}.sha256 must be a 64-character lowercase hex SHA-256 digest.`, `${prefix}.sha256`);
    const hasData = raw.data !== undefined;
    const hasUrl = nonEmptyString(raw.url);
    if (!hasData && !hasUrl) add("missing_receipt_source", `${prefix} must include inline data or a url reference.`, prefix);
    if (hasData && SHA256_HEX.test(sha) && !verifyInlineReceiptDigest(sha, raw.data)) {
      add("receipt_sha256_mismatch", `${prefix}.sha256 does not match the canonical SHA-256 digest of ${prefix}.data.`, `${prefix}.sha256`);
    }
    if (!isValidIsoUtc(raw.recordedAt)) {
      add("invalid_receipt_recorded_at", `${prefix}.recordedAt must be a valid ISO-8601 UTC timestamp.`, `${prefix}.recordedAt`);
    } else if (registeredEpoch !== null && !(registeredEpoch < Date.parse(raw.recordedAt))) {
      add("post_hoc_registration", `registered.registeredAt must strictly precede ${prefix}.recordedAt (${raw.recordedAt}).`, `${prefix}.recordedAt`);
    }
    if (Array.isArray(raw.additionalTimestamps)) {
      raw.additionalTimestamps.forEach((ts, tsIndex) => {
        if (!isValidIsoUtc(ts)) {
          add("invalid_receipt_recorded_at", `${prefix}.additionalTimestamps[${tsIndex}] must be a valid ISO-8601 UTC timestamp.`, `${prefix}.additionalTimestamps[${tsIndex}]`);
        } else if (registeredEpoch !== null && !(registeredEpoch < Date.parse(ts))) {
          add("post_hoc_registration", `registered.registeredAt must strictly precede ${prefix}.additionalTimestamps[${tsIndex}] (${ts}).`, `${prefix}.additionalTimestamps[${tsIndex}]`);
        }
      });
    }
    if (raw.positiveControlObserved === true) sawObserved = true;
    if (raw.positiveControlObserved === false) sawExplicitFalse = true;
    if (raw.verifierReceipt !== undefined) {
      sawVerifierReceipt = true;
      const verifierRecordedAt = extractVerifierRecordedAt(raw.verifierReceipt);
      if (verifierRecordedAt && isValidIsoUtc(verifierRecordedAt) && registeredEpoch !== null && !(registeredEpoch < Date.parse(verifierRecordedAt))) {
        add("post_hoc_registration", `registered.registeredAt must strictly precede verifier receipt recordedAt (${verifierRecordedAt}).`, `${prefix}.verifierReceipt`);
      }
      const rawVerifierSlice =
        options.rawCapsuleJson !== undefined
          ? extractRawJsonSubtree(options.rawCapsuleJson, [...path, "verifierReceipt"])
          : null;
      const effectivePolicy = rawVerifierSlice
        ? { ...options.verifierPolicy, rawReceiptJson: rawVerifierSlice }
        : options.verifierPolicy;
      const evaluation = evaluateVerifierReceipt(raw.verifierReceipt, effectivePolicy);
      const hasSigFailure = evaluation.reasons.some((reason) => VERIFIER_SIGNATURE_HARD_FAIL_REASONS.has(reason));
      if (hasSigFailure) {
        add("verifier_receipt_signature_invalid", `Embedded verifier receipt failed Ed25519 signature verification (${evaluation.reasons.join(", ")}).`, `${prefix}.verifierReceipt`);
      }
      if (verdictOutcome === "cleared" && evaluation.status !== "PASS") {
        if (evaluation.status === "FAIL" || evaluation.reasons.includes("invalid_receipt_schema") || evaluation.reasons.includes("candidate_revision_mismatch")) {
          add("verifier_receipt_failed", `Embedded verifier receipt failed (${evaluation.reasons.join(", ") || evaluation.status}).`, `${prefix}.verifierReceipt`);
        }
        add("verifier_receipt_not_passed", `Embedded verifier receipt resolved to ${evaluation.status} (${evaluation.reasons.join(", ") || "not passed"}).`, `${prefix}.verifierReceipt`);
      }
    }
  });
  if (verdictOutcome === "cleared" && options.verifierPolicy?.requireSignature === true && !sawVerifierReceipt) {
    add("verifier_receipt_not_passed", "Signature verification was required, but no receipt includes a verifierReceipt.", "receipt.verifierReceipt");
  }
  return { positiveControlPassed: sawObserved && !sawExplicitFalse };
}

function validateGovernance(
  rawGovernance: unknown,
  registeredEpoch: number | null,
  options: ClaimCapsuleValidationOptions,
  add: AddFinding,
  retrievalEvidence: RetrievalGateEvidence,
): { stale: boolean } {
  let stale = false;
  const expectedRevision = options.expectedCandidateRevision?.trim();
  const needsBareRetrievalCheck = options.rankerSources !== undefined || options.expectedHoldoutSha256 !== undefined;
  if (rawGovernance === undefined) {
    if (needsBareRetrievalCheck) validateRetrievalGate({}, add, options.rankerSources, retrievalEvidence);
    if (expectedRevision) {
      stale = true;
      add("candidate_revision_mismatch", `Capsule has no governance.candidateRevision matching expected revision ${expectedRevision}.`, "governance.candidateRevision");
    }
    return { stale };
  }
  if (!isRecord(rawGovernance)) {
    if (needsBareRetrievalCheck) validateRetrievalGate({}, add, options.rankerSources, retrievalEvidence);
    add("invalid_governance", "governance must be an object.", "governance");
    if (expectedRevision) {
      stale = true;
      add("candidate_revision_mismatch", `Capsule governance is invalid for expected revision ${expectedRevision}.`, "governance.candidateRevision");
    }
    return { stale };
  }
  const candidateRevision = nonEmptyString(rawGovernance.candidateRevision) ? rawGovernance.candidateRevision.trim() : "";
  if (!candidateRevision) {
    add("missing_candidate_revision", "governance.candidateRevision must be a non-empty string.", "governance.candidateRevision");
  }
  if (expectedRevision && candidateRevision !== expectedRevision) {
    stale = true;
    add(
      "candidate_revision_mismatch",
      `Capsule candidateRevision ${JSON.stringify(candidateRevision || null)} does not match expected revision ${JSON.stringify(expectedRevision)}.`,
      "governance.candidateRevision",
    );
  }
  if (rawGovernance.strataSha256 !== undefined && (typeof rawGovernance.strataSha256 !== "string" || !SHA256_HEX.test(rawGovernance.strataSha256))) {
    add("invalid_strata_sha256", "governance.strataSha256 must be a 64-character lowercase hex SHA-256 digest.", "governance.strataSha256");
  }
  if (rawGovernance.licenseLineage !== undefined) {
    if (!isRecord(rawGovernance.licenseLineage) || !Array.isArray(rawGovernance.licenseLineage.inputs) || rawGovernance.licenseLineage.inputs.length === 0) {
      add("missing_license_lineage", "governance.licenseLineage.inputs must be a non-empty list of transitive artifacts.", "governance.licenseLineage");
    } else {
      const readOnlyEvalOnly = rawGovernance.licenseLineage.readOnlyEvalOnly === true;
      const allowlist = new Set((options.licenseAllowlist ?? DEFAULT_SPDX_ALLOWLIST).map((entry) => entry.trim().toLowerCase()));
      rawGovernance.licenseLineage.inputs.forEach((entry, index) => {
        const path = `governance.licenseLineage.inputs[${index}]`;
        if (!isRecord(entry) || !nonEmptyString(entry.artifact) || !nonEmptyString(entry.license)) {
          add("missing_license_provenance", `${path} must specify non-empty artifact and license.`, path);
          return;
        }
        const spdx = entry.license.trim().toLowerCase();
        if (!readOnlyEvalOnly && !allowlist.has(spdx)) {
          add("disallowed_license", `Artifact ${entry.artifact} has license ${JSON.stringify(entry.license)} outside SPDX allowlist (${[...allowlist].join(", ")}).`, path);
        }
      });
    }
  }
  if (rawGovernance.blindPassBudget !== undefined) {
    const budget = rawGovernance.blindPassBudget;
    if (!isRecord(budget) || typeof budget.used !== "number" || !Number.isInteger(budget.used) || budget.used < 0) {
      add("invalid_blind_pass_budget", "governance.blindPassBudget.used must be a non-negative integer.", "governance.blindPassBudget");
    } else {
      const limit = budget.limit === undefined ? 1 : budget.limit;
      if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1) {
        add("invalid_blind_pass_budget", "governance.blindPassBudget.limit must be a positive integer.", "governance.blindPassBudget");
      } else if (budget.used > limit) {
        add("blind_pass_budget_exceeded", `Blind pass budget exceeded: used ${budget.used} exceeds limit ${limit}.`, "governance.blindPassBudget");
      }
    }
  }
  if (rawGovernance.quantParityReceipt !== undefined) {
    const qp = rawGovernance.quantParityReceipt;
    if (!isRecord(qp)) {
      add("invalid_quant_parity_receipt", "governance.quantParityReceipt must be an object.", "governance.quantParityReceipt");
    } else {
      const logitCosine = typeof qp.logitCosine === "number" ? qp.logitCosine : null;
      const argmaxAgreement = typeof qp.argmaxAgreement === "number" ? qp.argmaxAgreement : null;
      const cosValid = logitCosine !== null && Number.isFinite(logitCosine) && logitCosine >= -1 && logitCosine <= 1;
      const argmaxValid = argmaxAgreement !== null && Number.isFinite(argmaxAgreement) && argmaxAgreement >= 0 && argmaxAgreement <= 1;
      if (!cosValid) add("invalid_quant_parity_receipt", "quantParityReceipt.logitCosine must be a finite number in [-1, 1].", "governance.quantParityReceipt.logitCosine");
      if (!argmaxValid) add("invalid_quant_parity_receipt", "quantParityReceipt.argmaxAgreement must be a finite number in [0, 1].", "governance.quantParityReceipt.argmaxAgreement");
      if (cosValid && options.minQuantLogitCosine !== undefined && logitCosine < options.minQuantLogitCosine) {
        add("quant_parity_below_threshold", `quantParityReceipt.logitCosine ${logitCosine} is below ${options.minQuantLogitCosine}.`, "governance.quantParityReceipt.logitCosine");
      }
      if (argmaxValid && options.minQuantArgmaxAgreement !== undefined && argmaxAgreement < options.minQuantArgmaxAgreement) {
        add("quant_parity_below_threshold", `quantParityReceipt.argmaxAgreement ${argmaxAgreement} is below ${options.minQuantArgmaxAgreement}.`, "governance.quantParityReceipt.argmaxAgreement");
      }
      if (qp.verifierRevisionSha256 !== undefined && (typeof qp.verifierRevisionSha256 !== "string" || !SHA256_HEX.test(qp.verifierRevisionSha256))) {
        add("invalid_quant_parity_receipt", "quantParityReceipt.verifierRevisionSha256 must be a 64-character lowercase hex SHA-256 digest.", "governance.quantParityReceipt.verifierRevisionSha256");
      }
      if (qp.auditSuiteSha256 !== undefined && (typeof qp.auditSuiteSha256 !== "string" || !SHA256_HEX.test(qp.auditSuiteSha256))) {
        add("invalid_quant_parity_receipt", "quantParityReceipt.auditSuiteSha256 must be a 64-character lowercase hex SHA-256 digest.", "governance.quantParityReceipt.auditSuiteSha256");
      }
      if (qp.recordedAt !== undefined) {
        if (!isValidIsoUtc(qp.recordedAt)) {
          add("invalid_quant_parity_receipt", "quantParityReceipt.recordedAt must be a valid ISO-8601 UTC timestamp.", "governance.quantParityReceipt.recordedAt");
        } else if (registeredEpoch !== null && !(registeredEpoch < Date.parse(qp.recordedAt))) {
          add("post_hoc_registration", `registered.registeredAt must strictly precede quantParityReceipt.recordedAt (${qp.recordedAt}).`, "governance.quantParityReceipt.recordedAt");
        }
      }
    }
  }
  validateModelMakingGates(rawGovernance, add, options.rankerSources, retrievalEvidence);
  return { stale };
}

/** Validates one claim capsule cumulatively across its lifecycle state, iron rules, and governance bindings. */
export function validateClaimCapsule(
  input: unknown,
  options: ClaimCapsuleValidationOptions = {},
): ClaimCapsuleValidationResult {
  const findings: ClaimCapsuleValidationFinding[] = [];
  const add: AddFinding = (code, message, field) => findings.push({ code, message, ...(field ? { field } : {}) });

  if (!isRecord(input)) {
    add("invalid_capsule", "Claim capsule must be a JSON object.");
    return { valid: false, state: null, effectiveStatus: "invalid", stale: false, checks: computeClaimCapsuleChecks(findings, false), findings, reasons: ["invalid_capsule"] };
  }
  if (input.version !== undefined && input.version !== 1) {
    add("invalid_version", "Claim capsule version must be 1 when specified.", "version");
  }
  const state = typeof input.state === "string" && (CLAIM_CAPSULE_STATES as readonly string[]).includes(input.state)
    ? (input.state as ClaimCapsuleState)
    : null;
  if (!state) {
    add("invalid_state", `state must be one of ${CLAIM_CAPSULE_STATES.join(", ")}.`, "state");
    return { valid: false, state: null, effectiveStatus: "invalid", stale: false, checks: computeClaimCapsuleChecks(findings, false), findings, reasons: [...new Set(findings.map((f) => f.code))] };
  }

  const level = STATE_LEVEL[state];
  if (typeof input.capsule !== "string" || !CAPSULE_ID_PATTERN.test(input.capsule)) {
    add("invalid_capsule_id", "capsule must be a kebab-case identifier matching /^[a-z0-9][a-z0-9-]{0,63}$/.", "capsule");
  }
  if (!nonEmptyString(input.title)) add("missing_title", "title must be a non-empty string.", "title");
  if (!nonEmptyString(input.claim)) add("missing_claim", "claim must be a non-empty string.", "claim");

  let registeredEpoch: number | null = null;
  if (level >= 1 || input.registered !== undefined) {
    if (!isRecord(input.registered)) {
      add("missing_registration", "registered block is required from state \"registered\" onward.", "registered");
    } else {
      if (!nonEmptyString(input.registered.decisionRule)) add("missing_decision_rule", "registered.decisionRule must be non-empty.", "registered.decisionRule");
      if (!isValidIsoUtc(input.registered.registeredAt)) {
        add("invalid_registered_at", "registered.registeredAt must be a valid ISO-8601 UTC timestamp.", "registered.registeredAt");
      } else {
        registeredEpoch = Date.parse(input.registered.registeredAt);
      }
      if (!nonEmptyString(input.registered.positiveControl)) {
        add("missing_positive_control", "registered.positiveControl must name a positive control signal.", "registered.positiveControl");
      }
    }
    if (level >= 1) {
      if (!isRecord(input.environment) || Object.keys(input.environment).length === 0) {
        add("missing_environment", "environment must be a non-empty object from state \"registered\" onward.", "environment");
      }
      if (!isRecord(input.rerun) || !nonEmptyString(input.rerun.command)) {
        add("missing_rerun_command", "rerun.command must be non-empty from state \"registered\" onward.", "rerun.command");
      }
    }
  }

  let verdictOutcome: ClaimVerdictOutcome | null = null;
  if (level >= 3 || input.verdict !== undefined) {
    if (!isRecord(input.verdict)) {
      add(state === "corrected" ? "missing_original_verdict" : "missing_verdict", "verdict block is required and cannot be omitted or deleted.", "verdict");
    } else {
      if (typeof input.verdict.outcome === "string" && (CLAIM_VERDICT_OUTCOMES as readonly string[]).includes(input.verdict.outcome)) {
        verdictOutcome = input.verdict.outcome as ClaimVerdictOutcome;
      } else {
        add("invalid_verdict_outcome", `verdict.outcome must be one of ${CLAIM_VERDICT_OUTCOMES.join(", ")}.`, "verdict.outcome");
      }
      if (!nonEmptyString(input.verdict.summary)) {
        add("missing_verdict_summary", "verdict.summary must be a non-empty string.", "verdict.summary");
      }
    }
  }

  const rawReceipts: IndexedReceiptEntry[] = [
    ...(input.receipt !== undefined ? [{ value: input.receipt, prefix: "receipt", path: ["receipt"] as const }] : []),
    ...(Array.isArray(input.receipts)
      ? input.receipts.map((value, index) => ({ value, prefix: `receipts[${index}]`, path: ["receipts", index] as const }))
      : []),
  ];
  if (level >= 2 || rawReceipts.length > 0) {
    if (rawReceipts.length === 0) {
      add("missing_receipt", "At least one hash-pinned receipt is required from state \"run\" onward.", "receipt");
    } else {
      const { positiveControlPassed } = validateReceipts(rawReceipts, registeredEpoch, verdictOutcome, options, add);
      if (verdictOutcome === "cleared" && !positiveControlPassed) {
        add("missing_positive_control", "A \"cleared\" verdict requires receipt.positiveControlObserved === true.", "receipt.positiveControlObserved");
      }
    }
  }

  if (state === "corrected") {
    if (!Array.isArray(input.corrections) || input.corrections.length === 0) {
      add("missing_corrections", "State \"corrected\" requires a non-empty corrections[] array striking the original text in place.", "corrections");
    } else {
      input.corrections.forEach((entry, index) => {
        const path = `corrections[${index}]`;
        if (!isRecord(entry)) {
          add("invalid_correction", `${path} must be an object.`, path);
          return;
        }
        if (!nonEmptyString(entry.originalText)) add("missing_correction_original_text", `${path}.originalText must preserve the struck original text.`, `${path}.originalText`);
        if (!nonEmptyString(entry.correctedText)) add("missing_correction_corrected_text", `${path}.correctedText must be non-empty.`, `${path}.correctedText`);
        if (!nonEmptyString(entry.reason)) add("missing_correction_reason", `${path}.reason must be non-empty.`, `${path}.reason`);
        if (!isValidIsoDateOrUtc(entry.date)) add("invalid_correction_date", `${path}.date must be a valid ISO-8601 date or UTC timestamp.`, `${path}.date`);
      });
    }
  }

  if (state === "superseded") {
    if (typeof input.supersededBy !== "string" || !CAPSULE_ID_PATTERN.test(input.supersededBy)) {
      add("missing_superseded_by", "State \"superseded\" requires a kebab-case supersededBy successor capsule id.", "supersededBy");
    } else if (input.supersededBy === input.capsule) {
      add("self_superseding_capsule", "supersededBy cannot reference the same capsule id.", "supersededBy");
    }
  }

  const retrievalPayloads = rawReceipts.flatMap(({ value }) =>
    isRecord(value) && isRecord(value.data) && Array.isArray(value.data.retrievalCases)
      ? [value.data.retrievalCases] : []);
  const retrievalEvidence: RetrievalGateEvidence = {
    cases: retrievalPayloads.length === 1 ? retrievalPayloads[0] : undefined,
    ...(options.expectedHoldoutSha256 !== undefined ? { expectedHoldoutSha256: options.expectedHoldoutSha256 } : {}),
    ...(options.holdoutIsolation ? { holdoutIsolation: options.holdoutIsolation } : {}),
    ...(options.agentReadableRoots ? { agentReadableRoots: options.agentReadableRoots } : {}),
  };
  const { stale } = validateGovernance(input.governance, registeredEpoch, options, add, retrievalEvidence);
  const reasons = [...new Set(findings.map((finding) => finding.code))];
  const valid = findings.length === 0;
  const effectiveStatus: ClaimCapsuleEffectiveStatus = stale
    ? "stale" : !valid ? "invalid" : state === "verdict" ? verdictOutcome! : state;

  return { valid, state, effectiveStatus, stale, checks: computeClaimCapsuleChecks(findings, stale), findings, reasons };
}
