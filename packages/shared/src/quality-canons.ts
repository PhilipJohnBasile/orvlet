// Versioned quality canons with weighted, evidence-gated criteria (specs/quality-canons.md, row 1699).
// Pure TypeScript implementation (no node:crypto import so it remains renderer/preload-safe).

export type QualityCriterionSeverity = "critical" | "major" | "minor";
export type QualityCriterionStatus = "pass" | "partial" | "fail" | "unknown";

export interface QualityCriterion {
  id: string;
  title: string;
  weight: number;
  required: boolean;
  severity: QualityCriterionSeverity;
  evidenceRequired: boolean;
  acceptedEvidenceKinds?: readonly string[];
}

export interface QualityCanon {
  format: "orvlet-quality-canon";
  schemaVersion: 1;
  id: string;
  slug: string;
  version: string;
  title: string;
  principles: readonly string[];
  failurePatterns: readonly string[];
  passThreshold: number;
  publishedBy: "owner";
  publishedAt: string;
  criteria: readonly QualityCriterion[];
  sha256: string;
}

export interface QualityEvidenceItem {
  kind: string;
  ref: string;
  summary?: string;
}

export interface QualityTaskCriterionInput {
  criterionId: string;
  status: QualityCriterionStatus;
  evidence?: readonly QualityEvidenceItem[];
  notes?: string;
}

export interface QualityTaskEvaluationInput {
  taskId: string;
  modelId: string;
  results: readonly QualityTaskCriterionInput[];
}

export interface QualityCriterionScoreResult {
  criterionId: string;
  reportedStatus: QualityCriterionStatus;
  effectiveStatus: QualityCriterionStatus;
  downgradedForMissingEvidence: boolean;
  weight: number;
  weightedPoints: number;
  required: boolean;
  severity: QualityCriterionSeverity;
}

export interface QualityTaskScoreReport {
  canonId: string;
  canonSha256: string;
  taskId: string;
  modelId: string;
  weightedScore: number;
  requiredPassed: boolean;
  criticalFailures: string[];
  downgradedCriteria: string[];
  passed: boolean;
  criteria: QualityCriterionScoreResult[];
}

export interface QualityCriterionRetention {
  criterionId: string;
  required: boolean;
  severity: QualityCriterionSeverity;
  baselinePassCount: number;
  candidatePassCount: number;
  regressedTasks: string[];
}

export interface QualityCanonRetentionReport {
  canonId: string;
  canonSha256: string;
  baselineModelId: string;
  candidateModelId: string;
  taskCount: number;
  baselineMeanScore: number;
  candidateMeanScore: number;
  retentionRatio: number;
  baselinePassRate: number;
  candidatePassRate: number;
  passRateDelta: number;
  minRetentionRatio: number;
  requiredRegressions: string[];
  criterionRetention: QualityCriterionRetention[];
  heldUp: boolean;
}

const SLUG_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/u;
const SEMVER_RE = /^\d+\.\d+\.\d+$/u;

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const rotr = (x: number, n: number): number => (x >>> n) | (x << (32 - n));

export function sha256HexPure(input: string): string {
  const utf8 = new TextEncoder().encode(input);
  const bitLen = utf8.length * 8;
  const totalLen = ((utf8.length + 9 + 63) >> 6) << 6;
  const padded = new Uint8Array(totalLen);
  padded.set(utf8);
  padded[utf8.length] = 0x80;
  const view = new DataView(padded.buffer);
  view.setUint32(totalLen - 8, Math.floor(bitLen / 0x100000000), false);
  view.setUint32(totalLen - 4, bitLen >>> 0, false);

  let h0 = 0x6a09e667, h1 = 0xbb67ae85, h2 = 0x3c6ef372, h3 = 0xa54ff53a;
  let h4 = 0x510e527f, h5 = 0x9b05688c, h6 = 0x1f83d9ab, h7 = 0x5be0cd19;
  const w = new Uint32Array(64);

  for (let offset = 0; offset < totalLen; offset += 64) {
    for (let i = 0; i < 16; i += 1) w[i] = view.getUint32(offset + i * 4, false);
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(w[i - 15]!, 7) ^ rotr(w[i - 15]!, 18) ^ (w[i - 15]! >>> 3);
      const s1 = rotr(w[i - 2]!, 17) ^ rotr(w[i - 2]!, 19) ^ (w[i - 2]! >>> 10);
      w[i] = (w[i - 16]! + s0 + w[i - 7]! + s1) >>> 0;
    }
    let a = h0, b = h1, c = h2, d = h3, e = h4, f = h5, g = h6, h = h7;
    for (let i = 0; i < 64; i += 1) {
      const S1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + S1 + ch + SHA256_K[i]! + w[i]!) >>> 0;
      const S0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (S0 + maj) >>> 0;
      h = g; g = f; f = e; e = (d + temp1) >>> 0; d = c; c = b; b = a; a = (temp1 + temp2) >>> 0;
    }
    h0 = (h0 + a) >>> 0; h1 = (h1 + b) >>> 0; h2 = (h2 + c) >>> 0; h3 = (h3 + d) >>> 0;
    h4 = (h4 + e) >>> 0; h5 = (h5 + f) >>> 0; h6 = (h6 + g) >>> 0; h7 = (h7 + h) >>> 0;
  }
  return [h0, h1, h2, h3, h4, h5, h6, h7].map((v) => v.toString(16).padStart(8, "0")).join("");
}

function canonicalPayloadForHash(canon: Omit<QualityCanon, "sha256" | "publishedAt">): string {
  return JSON.stringify({
    format: canon.format,
    schemaVersion: canon.schemaVersion,
    id: canon.id,
    slug: canon.slug,
    version: canon.version,
    title: canon.title,
    principles: [...canon.principles],
    failurePatterns: [...canon.failurePatterns],
    passThreshold: canon.passThreshold,
    publishedBy: canon.publishedBy,
    criteria: canon.criteria.map((c) => ({
      id: c.id,
      title: c.title,
      weight: c.weight,
      required: c.required,
      severity: c.severity,
      evidenceRequired: c.evidenceRequired,
      acceptedEvidenceKinds: c.acceptedEvidenceKinds ? [...c.acceptedEvidenceKinds].sort() : [],
    })),
  });
}

export function createQualityCanon(input: {
  slug: string;
  version: string;
  title: string;
  principles?: readonly string[];
  failurePatterns?: readonly string[];
  passThreshold?: number;
  publishedBy: string;
  publishedAt?: string;
  criteria: readonly QualityCriterion[];
}): QualityCanon {
  if (input.publishedBy !== "owner") {
    throw new Error("Only the owner may publish a quality canon (publishedBy must be 'owner').");
  }
  const slug = input.slug.trim();
  const version = input.version.trim();
  if (!SLUG_RE.test(slug)) throw new Error(`Invalid quality canon slug '${input.slug}': expected lowercase kebab-case.`);
  if (!SEMVER_RE.test(version)) throw new Error(`Invalid quality canon version '${input.version}': expected MAJOR.MINOR.PATCH.`);
  const title = input.title.trim();
  if (!title) throw new Error("Quality canon title must be non-empty.");
  const passThreshold = input.passThreshold ?? 0.8;
  if (!(typeof passThreshold === "number" && Number.isFinite(passThreshold) && passThreshold > 0 && passThreshold <= 1)) {
    throw new Error("Quality canon passThreshold must be in (0, 1].");
  }
  if (!Array.isArray(input.criteria) || input.criteria.length === 0) {
    throw new Error("Quality canon must define at least one criterion.");
  }
  const seenIds = new Set<string>();
  const normalizedCriteria: QualityCriterion[] = input.criteria.map((c) => {
    const id = c.id.trim();
    if (!id || seenIds.has(id)) throw new Error(`Duplicate or empty criterion id '${c.id}'.`);
    seenIds.add(id);
    if (!(typeof c.weight === "number" && Number.isFinite(c.weight) && c.weight > 0)) {
      throw new Error(`Criterion '${id}' must have a positive finite weight.`);
    }
    if (!["critical", "major", "minor"].includes(c.severity)) {
      throw new Error(`Criterion '${id}' has invalid severity '${String(c.severity)}'.`);
    }
    return {
      id,
      title: c.title.trim() || id,
      weight: c.weight,
      required: Boolean(c.required),
      severity: c.severity,
      evidenceRequired: Boolean(c.evidenceRequired),
      ...(c.acceptedEvidenceKinds && c.acceptedEvidenceKinds.length > 0
        ? { acceptedEvidenceKinds: [...c.acceptedEvidenceKinds].map((k) => k.trim()).filter(Boolean).sort() }
        : {}),
    };
  });

  const base: Omit<QualityCanon, "sha256" | "publishedAt"> = {
    format: "orvlet-quality-canon",
    schemaVersion: 1,
    id: `${slug}@${version}`,
    slug,
    version,
    title,
    principles: (input.principles ?? []).map((p) => p.trim()).filter(Boolean),
    failurePatterns: (input.failurePatterns ?? []).map((p) => p.trim()).filter(Boolean),
    passThreshold,
    publishedBy: "owner",
    criteria: normalizedCriteria,
  };
  return {
    ...base,
    publishedAt: input.publishedAt ?? new Date().toISOString(),
    sha256: sha256HexPure(canonicalPayloadForHash(base)),
  };
}

export function verifyQualityCanon(canon: unknown): { ok: true; canon: QualityCanon } | { ok: false; error: string } {
  if (typeof canon !== "object" || canon === null) return { ok: false, error: "Canon must be a JSON object." };
  const record = canon as Partial<QualityCanon>;
  if (record.format !== "orvlet-quality-canon" || record.schemaVersion !== 1) {
    return { ok: false, error: "Unsupported canon format or schemaVersion." };
  }
  try {
    const rebuilt = createQualityCanon({
      slug: String(record.slug ?? ""),
      version: String(record.version ?? ""),
      title: String(record.title ?? ""),
      principles: Array.isArray(record.principles) ? record.principles : [],
      failurePatterns: Array.isArray(record.failurePatterns) ? record.failurePatterns : [],
      passThreshold: record.passThreshold,
      publishedBy: String(record.publishedBy ?? ""),
      publishedAt: typeof record.publishedAt === "string" ? record.publishedAt : undefined,
      criteria: Array.isArray(record.criteria) ? (record.criteria as QualityCriterion[]) : [],
    });
    if (record.id !== rebuilt.id) return { ok: false, error: `Canon id '${String(record.id)}' does not match '${rebuilt.id}'.` };
    if (record.sha256 !== rebuilt.sha256) {
      return { ok: false, error: `Canon SHA-256 mismatch: expected ${rebuilt.sha256}, got ${String(record.sha256)}.` };
    }
    return { ok: true, canon: rebuilt };
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

function hasValidEvidence(criterion: QualityCriterion, evidence: readonly QualityEvidenceItem[] | undefined): boolean {
  if (!evidence || evidence.length === 0) return false;
  const accepted =
    criterion.acceptedEvidenceKinds && criterion.acceptedEvidenceKinds.length > 0
      ? new Set(criterion.acceptedEvidenceKinds)
      : null;
  return evidence.some(
    (item) =>
      typeof item.kind === "string" &&
      item.kind.trim().length > 0 &&
      typeof item.ref === "string" &&
      item.ref.trim().length > 0 &&
      (accepted === null || accepted.has(item.kind.trim())),
  );
}

const multiplierForStatus = (status: QualityCriterionStatus): number =>
  status === "pass" ? 1 : status === "partial" ? 0.5 : 0;

export function scoreTaskAgainstCanon(canon: QualityCanon, evaluation: QualityTaskEvaluationInput): QualityTaskScoreReport {
  const checked = verifyQualityCanon(canon);
  if (!checked.ok) throw new Error(`Invalid quality canon: ${checked.error}`);
  const byId = new Map(evaluation.results.map((r) => [r.criterionId, r]));
  let totalWeight = 0, earnedWeight = 0, requiredPassed = true;
  const criticalFailures: string[] = [], downgradedCriteria: string[] = [];

  const criteriaResults: QualityCriterionScoreResult[] = checked.canon.criteria.map((criterion) => {
    const reported = byId.get(criterion.id);
    const reportedStatus: QualityCriterionStatus = reported?.status ?? "unknown";
    let effectiveStatus: QualityCriterionStatus = reportedStatus;
    let downgradedForMissingEvidence = false;

    if (
      criterion.evidenceRequired &&
      (reportedStatus === "pass" || reportedStatus === "partial") &&
      !hasValidEvidence(criterion, reported?.evidence)
    ) {
      effectiveStatus = "unknown";
      downgradedForMissingEvidence = true;
      downgradedCriteria.push(criterion.id);
    }

    const weightedPoints = criterion.weight * multiplierForStatus(effectiveStatus);
    totalWeight += criterion.weight;
    earnedWeight += weightedPoints;
    if (criterion.required && effectiveStatus !== "pass") requiredPassed = false;
    if (criterion.severity === "critical" && effectiveStatus !== "pass") criticalFailures.push(criterion.id);

    return {
      criterionId: criterion.id,
      reportedStatus,
      effectiveStatus,
      downgradedForMissingEvidence,
      weight: criterion.weight,
      weightedPoints,
      required: criterion.required,
      severity: criterion.severity,
    };
  });

  const weightedScore = totalWeight > 0 ? Number((earnedWeight / totalWeight).toFixed(6)) : 0;
  const passed = requiredPassed && criticalFailures.length === 0 && weightedScore >= checked.canon.passThreshold;

  return {
    canonId: checked.canon.id,
    canonSha256: checked.canon.sha256,
    taskId: evaluation.taskId,
    modelId: evaluation.modelId,
    weightedScore,
    requiredPassed,
    criticalFailures,
    downgradedCriteria,
    passed,
    criteria: criteriaResults,
  };
}

export function compareCanonRetention(
  canon: QualityCanon,
  baselineEvaluations: readonly QualityTaskEvaluationInput[],
  candidateEvaluations: readonly QualityTaskEvaluationInput[],
  options?: { minRetentionRatio?: number },
): QualityCanonRetentionReport {
  const checked = verifyQualityCanon(canon);
  if (!checked.ok) throw new Error(`Invalid quality canon: ${checked.error}`);
  if (baselineEvaluations.length === 0 || candidateEvaluations.length === 0) {
    throw new Error("Retention comparison requires non-empty baseline and candidate evaluations.");
  }
  const baselineScores = baselineEvaluations.map((ev) => scoreTaskAgainstCanon(checked.canon, ev));
  const candidateScores = candidateEvaluations.map((ev) => scoreTaskAgainstCanon(checked.canon, ev));
  const candidateByTask = new Map(candidateScores.map((s) => [s.taskId, s]));
  if (baselineScores.length !== candidateScores.length) {
    throw new Error("Baseline and candidate evaluations must cover the exact same tasks.");
  }
  for (const base of baselineScores) {
    if (!candidateByTask.has(base.taskId)) throw new Error(`Candidate evaluations are missing task '${base.taskId}'.`);
  }

  const taskCount = baselineScores.length;
  const baselineMeanScore = Number((baselineScores.reduce((sum, s) => sum + s.weightedScore, 0) / taskCount).toFixed(6));
  const candidateMeanScore = Number((candidateScores.reduce((sum, s) => sum + s.weightedScore, 0) / taskCount).toFixed(6));
  const retentionRatio =
    baselineMeanScore > 0 ? Number((candidateMeanScore / baselineMeanScore).toFixed(6)) : candidateMeanScore > 0 ? 1 : 0;
  const baselinePassRate = Number((baselineScores.filter((s) => s.passed).length / taskCount).toFixed(6));
  const candidatePassRate = Number((candidateScores.filter((s) => s.passed).length / taskCount).toFixed(6));
  const passRateDelta = Number((candidatePassRate - baselinePassRate).toFixed(6));

  const requiredRegressions: string[] = [];
  const criterionRetention: QualityCriterionRetention[] = checked.canon.criteria.map((criterion) => {
    let baselinePassCount = 0, candidatePassCount = 0;
    const regressedTasks: string[] = [];
    for (const base of baselineScores) {
      const cand = candidateByTask.get(base.taskId)!;
      const basePassed = base.criteria.find((c) => c.criterionId === criterion.id)?.effectiveStatus === "pass";
      const candPassed = cand.criteria.find((c) => c.criterionId === criterion.id)?.effectiveStatus === "pass";
      if (basePassed) baselinePassCount += 1;
      if (candPassed) candidatePassCount += 1;
      if (basePassed && !candPassed) regressedTasks.push(base.taskId);
    }
    if (criterion.required && regressedTasks.length > 0) requiredRegressions.push(criterion.id);
    return {
      criterionId: criterion.id,
      required: criterion.required,
      severity: criterion.severity,
      baselinePassCount,
      candidatePassCount,
      regressedTasks,
    };
  });

  const minRetentionRatio = options?.minRetentionRatio ?? 0.95;
  const heldUp = retentionRatio >= minRetentionRatio && requiredRegressions.length === 0;
  return {
    canonId: checked.canon.id,
    canonSha256: checked.canon.sha256,
    baselineModelId: baselineScores[0]!.modelId,
    candidateModelId: candidateScores[0]!.modelId,
    taskCount,
    baselineMeanScore,
    candidateMeanScore,
    retentionRatio,
    baselinePassRate,
    candidatePassRate,
    passRateDelta,
    minRetentionRatio,
    requiredRegressions,
    criterionRetention,
    heldUp,
  };
}
