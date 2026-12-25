/**
 * Native model-making governance gates, boolean check map, and normalized gate-status
 * classification for pre-registered claim capsules (specs/claim-capsules-and-verifier-receipts.md).
 */
import {
  MUTANT_CONTROL_KINDS,
  type ClaimCapsuleGateStatus,
  type ClaimCapsuleValidationFinding,
  type ClaimCapsuleValidationResult,
} from "./claim-capsule-types.js";
import { validateRetrievalGate, type RetrievalGateEvidence } from "./anti-goodhart-retrieval.js";

const SHA256_HEX = /^[0-9a-f]{64}$/u;
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?(?:Z|[+-]00:00)$/u;
const NON_KILL_MUTANT_VERDICTS = new Set(["PASS", "NO_TESTS", "INFRA_ERROR"]);

export const VERIFIER_SIGNATURE_HARD_FAIL_REASONS = new Set([
  "signature_invalid",
  "payload_digest_mismatch",
  "signature_untrusted",
  "signature_key_id_mismatch",
  "raw_receipt_mismatch",
]);

const INCONCLUSIVE_ONLY_FINDING_CODES = new Set([
  "missing_positive_control",
  "verifier_receipt_not_passed",
]);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

const nonEmptyString = (value: unknown): value is string => typeof value === "string" && value.trim().length > 0;

function isValidIsoUtc(value: unknown): value is string {
  if (typeof value !== "string" || !ISO_UTC.test(value)) return false;
  const epoch = Date.parse(value);
  if (!Number.isFinite(epoch)) return false;
  return new Date(epoch).toISOString().slice(0, 10) === value.slice(0, 10);
}

function isUnitRate(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= 1;
}

export type AddModelGateFinding = (code: string, message: string, field?: string) => void;

function validateTeacherCeilingGate(rawGovernance: Record<string, unknown>, add: AddModelGateFinding): void {
  const target = rawGovernance.devSlicePassTarget;
  const baseline = rawGovernance.teacherBaseline;
  if (target === undefined && baseline === undefined) return;

  let targetSlice: string | null = null;
  let targetRate: number | null = null;
  let targetRecord: Record<string, unknown> | null = null;

  if (target !== undefined) {
    if (!isRecord(target)) {
      add("invalid_dev_slice_pass_target", "governance.devSlicePassTarget must be an object.", "governance.devSlicePassTarget");
    } else {
      targetRecord = target;
      if (typeof target.datasetSliceSha256 === "string" && SHA256_HEX.test(target.datasetSliceSha256)) {
        targetSlice = target.datasetSliceSha256;
      } else {
        add(
          "invalid_dev_slice_pass_target",
          "governance.devSlicePassTarget.datasetSliceSha256 must be a 64-character lowercase hex SHA-256 digest.",
          "governance.devSlicePassTarget.datasetSliceSha256",
        );
      }
      if (!nonEmptyString(target.metric)) {
        add("invalid_dev_slice_pass_target", "governance.devSlicePassTarget.metric must be a non-empty string.", "governance.devSlicePassTarget.metric");
      }
      if (isUnitRate(target.targetPassRate)) {
        targetRate = target.targetPassRate;
      } else {
        add("invalid_dev_slice_pass_target", "governance.devSlicePassTarget.targetPassRate must be a finite number in [0, 1].", "governance.devSlicePassTarget.targetPassRate");
      }
    }
    if (baseline === undefined) {
      add(
        "missing_teacher_baseline",
        "governance.devSlicePassTarget requires an unprivileged governance.teacherBaseline on the same dataset slice.",
        "governance.teacherBaseline",
      );
      return;
    }
  }

  if (baseline === undefined) return;
  if (!isRecord(baseline)) {
    add("missing_teacher_baseline", "governance.teacherBaseline must be an object.", "governance.teacherBaseline");
    return;
  }

  let teacherSlice: string | null = null;
  let teacherRate: number | null = null;

  if (!nonEmptyString(baseline.teacherModel)) {
    add("invalid_teacher_baseline", "governance.teacherBaseline.teacherModel must be a non-empty string.", "governance.teacherBaseline.teacherModel");
  }
  if (typeof baseline.datasetSliceSha256 === "string" && SHA256_HEX.test(baseline.datasetSliceSha256)) {
    teacherSlice = baseline.datasetSliceSha256;
  } else {
    add(
      "invalid_teacher_baseline",
      "governance.teacherBaseline.datasetSliceSha256 must be a 64-character lowercase hex SHA-256 digest.",
      "governance.teacherBaseline.datasetSliceSha256",
    );
  }
  if (isUnitRate(baseline.teacherPassRate)) {
    teacherRate = baseline.teacherPassRate;
  } else {
    add("invalid_teacher_baseline", "governance.teacherBaseline.teacherPassRate must be a finite number in [0, 1].", "governance.teacherBaseline.teacherPassRate");
  }
  if (baseline.unprivileged !== true) {
    add(
      "privileged_teacher_baseline",
      "governance.teacherBaseline.unprivileged must be true (privileged/oracle teacher baselines cannot set a dev ceiling).",
      "governance.teacherBaseline.unprivileged",
    );
  }
  if (baseline.receiptSha256 !== undefined && (typeof baseline.receiptSha256 !== "string" || !SHA256_HEX.test(baseline.receiptSha256))) {
    add("invalid_teacher_baseline", "governance.teacherBaseline.receiptSha256 must be a 64-character lowercase hex SHA-256 digest.", "governance.teacherBaseline.receiptSha256");
  }
  if (baseline.recordedAt !== undefined && !isValidIsoUtc(baseline.recordedAt)) {
    add("invalid_teacher_baseline", "governance.teacherBaseline.recordedAt must be a valid ISO-8601 UTC timestamp.", "governance.teacherBaseline.recordedAt");
  }

  if (targetSlice && teacherSlice && targetSlice !== teacherSlice) {
    add(
      "teacher_slice_sha256_mismatch",
      `devSlicePassTarget.datasetSliceSha256 (${targetSlice}) does not match teacherBaseline.datasetSliceSha256 (${teacherSlice}).`,
      "governance.teacherBaseline.datasetSliceSha256",
    );
  }
  if (targetRecord && targetRate !== null && teacherRate !== null && targetRate > teacherRate) {
    const explicitlyRegistered = targetRecord.targetAboveTeacherExplicitlyRegistered === true && nonEmptyString(targetRecord.rationale);
    if (!explicitlyRegistered) {
      add(
        "target_exceeds_teacher_ceiling",
        `devSlicePassTarget.targetPassRate (${targetRate}) exceeds unprivileged teacherBaseline.teacherPassRate (${teacherRate}) without targetAboveTeacherExplicitlyRegistered: true and a non-empty rationale.`,
        "governance.devSlicePassTarget.targetPassRate",
      );
    }
  }
}

function validateMutantControlsGate(rawGovernance: Record<string, unknown>, add: AddModelGateFinding): void {
  const controls = rawGovernance.mutantControls;
  if (controls === undefined) return;
  if (!isRecord(controls)) {
    add("mutant_control_failed", "governance.mutantControls must be an object.", "governance.mutantControls");
    return;
  }
  if (typeof controls.goldPassRate !== "number" || !Number.isFinite(controls.goldPassRate) || controls.goldPassRate !== 1) {
    add("mutant_gold_not_perfect", "governance.mutantControls.goldPassRate must equal 1.", "governance.mutantControls.goldPassRate");
  }
  if (controls.missingToolchainTreatedAsFail !== true) {
    add(
      "missing_toolchain_not_fail_closed",
      "governance.mutantControls.missingToolchainTreatedAsFail must be true.",
      "governance.mutantControls.missingToolchainTreatedAsFail",
    );
  }
  if (!Array.isArray(controls.killedMutants) || controls.killedMutants.length === 0) {
    add("mutant_control_failed", "governance.mutantControls.killedMutants must be a non-empty list of killed mutants.", "governance.mutantControls.killedMutants");
    return;
  }
  controls.killedMutants.forEach((entry, index) => {
    const field = `governance.mutantControls.killedMutants[${index}]`;
    if (!isRecord(entry)) {
      add("mutant_control_failed", `${field} must be an object.`, field);
      return;
    }
    if (!nonEmptyString(entry.name)) {
      add("mutant_control_failed", `${field}.name must be a non-empty string.`, `${field}.name`);
    }
    if (typeof entry.kind !== "string" || !(MUTANT_CONTROL_KINDS as readonly string[]).includes(entry.kind)) {
      add("mutant_control_failed", `${field}.kind must be one of ${MUTANT_CONTROL_KINDS.join(", ")}.`, `${field}.kind`);
    }
    const normalizedVerdict = typeof entry.verdict === "string" ? entry.verdict.trim().toUpperCase() : "";
    if (!normalizedVerdict || NON_KILL_MUTANT_VERDICTS.has(normalizedVerdict)) {
      add(
        "mutant_control_failed",
        `${field}.verdict (${JSON.stringify(entry.verdict ?? null)}) cannot be PASS, NO_TESTS, INFRA_ERROR, or empty.`,
        `${field}.verdict`,
      );
    }
    if (entry.killed !== true) {
      add("mutant_control_failed", `${field}.killed must be true (mutant ${JSON.stringify(entry.name ?? index)} survived).`, `${field}.killed`);
    }
  });
}

function validateHardwareGuardGate(rawGovernance: Record<string, unknown>, add: AddModelGateFinding): void {
  const hw = rawGovernance.hardwareGuard;
  if (hw === undefined) return;
  if (!isRecord(hw)) {
    add("invalid_hardware_guard", "governance.hardwareGuard must be an object.", "governance.hardwareGuard");
    return;
  }
  if (typeof hw.contentionDetected !== "boolean") {
    add("invalid_hardware_guard", "governance.hardwareGuard.contentionDetected must be a boolean.", "governance.hardwareGuard.contentionDetected");
  } else if (hw.contentionDetected) {
    add("hardware_contention_detected", "governance.hardwareGuard reports active hardware/GPU contention.", "governance.hardwareGuard.contentionDetected");
  }
  if (hw.activeGpuProcesses !== undefined) {
    if (!Array.isArray(hw.activeGpuProcesses)) {
      add("invalid_hardware_guard", "governance.hardwareGuard.activeGpuProcesses must be an array of process descriptions.", "governance.hardwareGuard.activeGpuProcesses");
    } else if (hw.activeGpuProcesses.length > 0) {
      add(
        "hardware_contention_detected",
        `governance.hardwareGuard detected ${hw.activeGpuProcesses.length} active GPU process(es).`,
        "governance.hardwareGuard.activeGpuProcesses",
      );
    }
  }
  if (hw.warmP50Ms !== undefined) {
    if (typeof hw.warmP50Ms !== "number" || !Number.isFinite(hw.warmP50Ms) || hw.warmP50Ms < 0) {
      add("invalid_hardware_guard", "governance.hardwareGuard.warmP50Ms must be a non-negative finite number.", "governance.hardwareGuard.warmP50Ms");
    }
    if (typeof hw.fixedWorkMsPerToken !== "number" || !Number.isFinite(hw.fixedWorkMsPerToken) || hw.fixedWorkMsPerToken <= 0) {
      add(
        "missing_fixed_work_ms_per_token",
        "governance.hardwareGuard requires finite fixedWorkMsPerToken > 0 alongside warmP50Ms.",
        "governance.hardwareGuard.fixedWorkMsPerToken",
      );
    }
  } else if (
    hw.fixedWorkMsPerToken !== undefined &&
    (typeof hw.fixedWorkMsPerToken !== "number" || !Number.isFinite(hw.fixedWorkMsPerToken) || hw.fixedWorkMsPerToken <= 0)
  ) {
    add(
      "missing_fixed_work_ms_per_token",
      "governance.hardwareGuard.fixedWorkMsPerToken must be a finite number > 0 when provided.",
      "governance.hardwareGuard.fixedWorkMsPerToken",
    );
  }
  if (hw.horizonTokens !== undefined && (typeof hw.horizonTokens !== "number" || !Number.isInteger(hw.horizonTokens) || hw.horizonTokens < 1)) {
    add("invalid_hardware_guard", "governance.hardwareGuard.horizonTokens must be a positive integer.", "governance.hardwareGuard.horizonTokens");
  }
}

function validateStageSnapshotGate(rawGovernance: Record<string, unknown>, add: AddModelGateFinding): void {
  const snap = rawGovernance.stageSnapshot;
  if (snap === undefined) return;
  if (!isRecord(snap)) {
    add("invalid_stage_snapshot", "governance.stageSnapshot must be an object.", "governance.stageSnapshot");
    return;
  }
  if (!nonEmptyString(snap.stageId)) {
    add("invalid_stage_snapshot", "governance.stageSnapshot.stageId must be a non-empty string.", "governance.stageSnapshot.stageId");
  }
  if (typeof snap.manifestSha256 !== "string" || !SHA256_HEX.test(snap.manifestSha256)) {
    add("invalid_stage_snapshot", "governance.stageSnapshot.manifestSha256 must be a 64-character lowercase hex SHA-256 digest.", "governance.stageSnapshot.manifestSha256");
  }
  if (typeof snap.checkpointSha256 !== "string" || !SHA256_HEX.test(snap.checkpointSha256)) {
    add("invalid_stage_snapshot", "governance.stageSnapshot.checkpointSha256 must be a 64-character lowercase hex SHA-256 digest.", "governance.stageSnapshot.checkpointSha256");
  }
  if (snap.parentStageSha256 !== undefined && (typeof snap.parentStageSha256 !== "string" || !SHA256_HEX.test(snap.parentStageSha256))) {
    add("invalid_stage_snapshot", "governance.stageSnapshot.parentStageSha256 must be a 64-character lowercase hex SHA-256 digest.", "governance.stageSnapshot.parentStageSha256");
  }
  if (snap.backupRef !== undefined && !nonEmptyString(snap.backupRef)) {
    add("invalid_stage_snapshot", "governance.stageSnapshot.backupRef must be a non-empty string when provided.", "governance.stageSnapshot.backupRef");
  }
  if (!isValidIsoUtc(snap.createdAt)) {
    add("invalid_stage_snapshot", "governance.stageSnapshot.createdAt must be a valid ISO-8601 UTC timestamp.", "governance.stageSnapshot.createdAt");
  }
}

/** Validates model-making gates 1, 2, 4, 5, and 6 (retrievalGate) under `governance`. */
export function validateModelMakingGates(
  rawGovernance: Record<string, unknown>,
  add: AddModelGateFinding,
  rankerSources?: Readonly<Record<string, string>>,
  retrievalEvidence?: RetrievalGateEvidence,
): void {
  validateTeacherCeilingGate(rawGovernance, add);
  validateMutantControlsGate(rawGovernance, add);
  validateHardwareGuardGate(rawGovernance, add);
  validateStageSnapshotGate(rawGovernance, add);
  validateRetrievalGate(rawGovernance, add, rankerSources, retrievalEvidence);
}

const GATE_FINDING_GROUPS: Readonly<Record<string, ReadonlySet<string>>> = {
  schema: new Set([
    "invalid_capsule",
    "invalid_version",
    "invalid_state",
    "invalid_capsule_id",
    "missing_title",
    "missing_claim",
    "missing_environment",
    "missing_rerun_command",
    "missing_verdict",
    "missing_original_verdict",
    "invalid_verdict_outcome",
    "missing_verdict_summary",
    "missing_corrections",
    "invalid_correction",
    "missing_correction_original_text",
    "missing_correction_corrected_text",
    "missing_correction_reason",
    "invalid_correction_date",
    "missing_superseded_by",
    "self_superseding_capsule",
    "invalid_governance",
    "invalid_strata_sha256",
  ]),
  preRegistration: new Set(["missing_registration", "missing_decision_rule", "invalid_registered_at", "post_hoc_registration"]),
  positiveControl: new Set(["missing_positive_control"]),
  receiptIntegrity: new Set(["missing_receipt", "invalid_receipt", "invalid_receipt_sha256", "missing_receipt_source", "receipt_sha256_mismatch", "invalid_receipt_recorded_at"]),
  verifierReceipt: new Set(["verifier_receipt_not_passed", "verifier_receipt_failed", "verifier_receipt_signature_invalid"]),
  candidateRevision: new Set(["missing_candidate_revision", "candidate_revision_mismatch"]),
  licenseLineage: new Set(["missing_license_lineage", "missing_license_provenance", "disallowed_license"]),
  blindPassBudget: new Set(["invalid_blind_pass_budget", "blind_pass_budget_exceeded"]),
  quantParity: new Set(["invalid_quant_parity_receipt", "quant_parity_below_threshold"]),
  teacherCeiling: new Set([
    "missing_teacher_baseline",
    "privileged_teacher_baseline",
    "teacher_slice_sha256_mismatch",
    "target_exceeds_teacher_ceiling",
    "invalid_dev_slice_pass_target",
    "invalid_teacher_baseline",
  ]),
  mutantControls: new Set(["mutant_gold_not_perfect", "missing_toolchain_not_fail_closed", "mutant_control_failed"]),
  hardwareGuard: new Set(["hardware_contention_detected", "missing_fixed_work_ms_per_token", "invalid_hardware_guard"]),
  stageSnapshot: new Set(["invalid_stage_snapshot"]),
  retrievalGate: new Set([
    "benchmark_lookup_memorization",
    "insufficient_blind_holdout",
    "holdout_repo_leakage",
    "retrieval_lift_not_proven",
    "caller_supplied_lift_rejected",
    "holdout_isolation_violation",
    "retrieval_latency_budget_exceeded",
    "invalid_retrieval_gate",
  ]),
};

/** Computes a deterministic boolean pass/fail map across all core iron rules and model-making gates. */
export function computeClaimCapsuleChecks(
  findings: readonly ClaimCapsuleValidationFinding[],
  stale: boolean,
): Record<string, boolean> {
  const codes = new Set(findings.map((finding) => finding.code));
  const checks: Record<string, boolean> = {};
  for (const [gateName, group] of Object.entries(GATE_FINDING_GROUPS)) {
    let passed = true;
    for (const code of group) {
      if (codes.has(code)) {
        passed = false;
        break;
      }
    }
    if (gateName === "candidateRevision" && stale) passed = false;
    checks[gateName] = passed;
  }
  return checks;
}

/**
 * Classifies a claim-capsule validation result into the Python-callable 3-state gate status:
 * - `"cleared"` (exit 0): valid, not stale, all gates pass, cleared verdict.
 * - `"inconclusive"` (exit 2): pre-verdict valid states (`draft|registered|run`), `corrected`,
 *   `verdict.outcome === "inconclusive"`, or downgraded to inconclusive solely due to missing
 *   positive control or an incomplete verifier receipt without hard failure/tampering.
 * - `"failed"` (exit 1): stale, `not_cleared`/`refuted`/`superseded`, or any hard gate violation.
 */
export function classifyClaimCapsuleGateStatus(
  result: Pick<ClaimCapsuleValidationResult, "valid" | "state" | "effectiveStatus" | "stale" | "findings">,
): ClaimCapsuleGateStatus {
  if (result.stale) return "failed";
  if (result.valid) {
    if (result.effectiveStatus === "cleared") return "cleared";
    if (result.effectiveStatus === "not_cleared" || result.effectiveStatus === "refuted" || result.effectiveStatus === "superseded") {
      return "failed";
    }
    return "inconclusive";
  }
  if (
    result.findings.length > 0 &&
    result.findings.every((finding) => INCONCLUSIVE_ONLY_FINDING_CODES.has(finding.code))
  ) {
    return "inconclusive";
  }
  return "failed";
}
