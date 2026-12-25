/**
 * Soul version comparison and behavioral retention reporting (specs/soul-canons.md).
 * Pure over `GraphMemory`; re-exported by `@orvlet/shared/soul-canons`.
 */
import { createHash } from "node:crypto";
import { GraphMemory, type GraphNode } from "./graph-memory.js";

type CriterionStatus = "pass" | "warn" | "fail" | "unknown" | "not_applicable";
interface CriterionShape {
  id: string; key: string; title: string; description: string; weight: number; required: boolean; severity: string;
  evidenceRequired: boolean; minimumVerifiedEvidence: number; evidenceKinds: string[]; allowNotApplicable: boolean;
}
interface ModuleShape { id: string; title: string; description: string; principles: string[]; failurePatterns: string[]; criteria: CriterionShape[] }
interface CanonShape { schemaVersion: number; description: string; passThreshold: number; modules: ModuleShape[] }
interface EvaluationShape {
  subjectId: string; contextDigest?: string; score: number;
  versions: { ref: string; digest: string }[];
  criteria: { key: string; severity: string; required: boolean; effectiveStatus: CriterionStatus }[];
}

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
};
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");

export interface SoulVersionComparison {
  from: { id: string; ref: string; slug: string; version: string; digest: string; passThreshold: number };
  to: { id: string; ref: string; slug: string; version: string; digest: string; passThreshold: number };
  identicalDigest: boolean;
  passThresholdChanged: { from: number; to: number } | null;
  descriptionChanged: boolean;
  modules: {
    added: string[]; removed: string[];
    modified: { id: string; principlesAdded: string[]; principlesRemoved: string[]; failurePatternsAdded: string[]; failurePatternsRemoved: string[]; criteriaAdded: string[]; criteriaRemoved: string[] }[];
  };
  criteria: {
    added: { id: string; moduleId: string; weight: number; required: boolean; severity: string; evidenceRequired: boolean }[];
    removed: { id: string; moduleId: string }[];
    changed: { id: string; moduleId: string; changes: Record<string, { from: unknown; to: unknown }> }[];
  };
  summary: string;
}

function findSoulVersion(graph: GraphMemory, ref: string): GraphNode {
  const clean = ref.trim().replace(/^soul:/u, "");
  const node = graph.getNode(`soul:${clean}`);
  if (!node || node.kind !== "SoulVersion") throw new Error(`soul version not found: ${ref}`);
  return node;
}

/** Structural, tenet (principles & failure patterns), criterion, and digest diff between two published soul versions. */
export function compareSoulVersions(graph: GraphMemory, fromRef: string, toRef: string): SoulVersionComparison {
  const aNode = findSoulVersion(graph, fromRef);
  const bNode = findSoulVersion(graph, toRef);
  const aCanon = aNode.data.canon as CanonShape;
  const bCanon = bNode.data.canon as CanonShape;
  const aMods = new Map(aCanon.modules.map((m) => [m.id, m]));
  const bMods = new Map(bCanon.modules.map((m) => [m.id, m]));
  const modsAdded = [...bMods.keys()].filter((id) => !aMods.has(id)).sort();
  const modsRemoved = [...aMods.keys()].filter((id) => !bMods.has(id)).sort();
  const modifiedMods: SoulVersionComparison["modules"]["modified"] = [];
  const criteriaAdded: SoulVersionComparison["criteria"]["added"] = [];
  const criteriaRemoved: SoulVersionComparison["criteria"]["removed"] = [];
  const criteriaChanged: SoulVersionComparison["criteria"]["changed"] = [];
  const diffSet = (x: readonly string[], y: readonly string[]) => { const s = new Set(x); return y.filter((v) => !s.has(v)).sort(); };
  for (const [id, am] of aMods) {
    const bm = bMods.get(id);
    if (!bm) { for (const c of am.criteria) criteriaRemoved.push({ id: c.id, moduleId: id }); continue; }
    const ac = new Map(am.criteria.map((c) => [c.id, c]));
    const bc = new Map(bm.criteria.map((c) => [c.id, c]));
    const cAdd = [...bc.keys()].filter((k) => !ac.has(k)).sort();
    const cRem = [...ac.keys()].filter((k) => !bc.has(k)).sort();
    for (const k of cAdd) { const c = bc.get(k)!; criteriaAdded.push({ id: c.id, moduleId: id, weight: c.weight, required: c.required, severity: c.severity, evidenceRequired: c.evidenceRequired }); }
    for (const k of cRem) criteriaRemoved.push({ id: k, moduleId: id });
    for (const [k, c1] of ac) {
      const c2 = bc.get(k);
      if (!c2) continue;
      const changes: Record<string, { from: unknown; to: unknown }> = {};
      for (const field of ["title", "description", "weight", "required", "severity", "evidenceRequired", "minimumVerifiedEvidence", "evidenceKinds", "allowNotApplicable"] as const) {
        if (canonical(c1[field]) !== canonical(c2[field])) changes[field] = { from: c1[field], to: c2[field] };
      }
      if (Object.keys(changes).length > 0) criteriaChanged.push({ id: k, moduleId: id, changes });
    }
    const entry = {
      id, principlesAdded: diffSet(am.principles, bm.principles), principlesRemoved: diffSet(bm.principles, am.principles),
      failurePatternsAdded: diffSet(am.failurePatterns, bm.failurePatterns), failurePatternsRemoved: diffSet(bm.failurePatterns, am.failurePatterns),
      criteriaAdded: cAdd, criteriaRemoved: cRem,
    };
    if (entry.principlesAdded.length + entry.principlesRemoved.length + entry.failurePatternsAdded.length + entry.failurePatternsRemoved.length + cAdd.length + cRem.length > 0) modifiedMods.push(entry);
  }
  for (const id of modsAdded) for (const c of bMods.get(id)!.criteria) criteriaAdded.push({ id: c.id, moduleId: id, weight: c.weight, required: c.required, severity: c.severity, evidenceRequired: c.evidenceRequired });
  const aRef = `${String(aNode.data.slug)}@${String(aNode.data.version)}`;
  const bRef = `${String(bNode.data.slug)}@${String(bNode.data.version)}`;
  const passThresholdChanged = aCanon.passThreshold !== bCanon.passThreshold ? { from: aCanon.passThreshold, to: bCanon.passThreshold } : null;
  const identicalDigest = String(aNode.data.digest) === String(bNode.data.digest);
  const summary = identicalDigest
    ? `${aRef} and ${bRef} are digest-identical (${String(aNode.data.digest).slice(0, 12)}).`
    : `${aRef} -> ${bRef}: modules +${modsAdded.length}/-${modsRemoved.length}/~${modifiedMods.length}, criteria +${criteriaAdded.length}/-${criteriaRemoved.length}/~${criteriaChanged.length}${passThresholdChanged ? `, threshold ${passThresholdChanged.from} -> ${passThresholdChanged.to}` : ""}.`;
  return {
    from: { id: aNode.id, ref: aRef, slug: String(aNode.data.slug), version: String(aNode.data.version), digest: String(aNode.data.digest), passThreshold: aCanon.passThreshold },
    to: { id: bNode.id, ref: bRef, slug: String(bNode.data.slug), version: String(bNode.data.version), digest: String(bNode.data.digest), passThreshold: bCanon.passThreshold },
    identicalDigest, passThresholdChanged, descriptionChanged: aCanon.description !== bCanon.description,
    modules: { added: modsAdded, removed: modsRemoved, modified: modifiedMods },
    criteria: { added: criteriaAdded, removed: criteriaRemoved, changed: criteriaChanged },
    summary,
  };
}

export interface SoulRetentionDelta { evaluationIndex: number; subjectId: string; criterionKey: string; severity: string; required: boolean; baselineStatus: CriterionStatus; candidateStatus: CriterionStatus }
export interface SoulRetentionReport {
  comparable: boolean;
  incomparabilityReasons: string[];
  corpusSize: number;
  contextDigest: string | null;
  baselineScore: number;
  candidateScore: number;
  retentionRatio: number;
  minimumRetention: number;
  passed: boolean;
  regressions: SoulRetentionDelta[];
  criticalRegressions: SoulRetentionDelta[];
  requiredRegressions: SoulRetentionDelta[];
  improvements: SoulRetentionDelta[];
  summary: string;
}

const RANK: Record<CriterionStatus, number> = { pass: 3, warn: 2, not_applicable: 2, unknown: 1, fail: 0 };
const evalDigest = (ev: EvaluationShape): string => ev.contextDigest || digest({ versions: [...ev.versions].map((v) => ({ ref: v.ref, digest: v.digest })).sort((a, b) => a.ref.localeCompare(b.ref)), criteria: ev.criteria.map((c) => c.key).sort() });

/** Behavioral retention comparison across one evaluation pair or an identical task corpus under matching soul digests. */
export function buildSoulRetentionReport(
  graph: GraphMemory,
  baselineEvaluationIds: string | readonly string[],
  candidateEvaluationIds: string | readonly string[],
  options: { minimumRetention?: number } = {},
): SoulRetentionReport {
  const minimumRetention = options.minimumRetention ?? 0.95;
  if (!Number.isFinite(minimumRetention) || minimumRetention < 0 || minimumRetention > 1) throw new Error("minimumRetention must be between 0 and 1");
  const baseIds = typeof baselineEvaluationIds === "string" ? [baselineEvaluationIds] : [...baselineEvaluationIds];
  const candIds = typeof candidateEvaluationIds === "string" ? [candidateEvaluationIds] : [...candidateEvaluationIds];
  if (baseIds.length === 0 || baseIds.length !== candIds.length) throw new Error("baseline and candidate evaluation lists must be non-empty and have the same length");
  const readEval = (id: string): EvaluationShape => {
    const node = graph.getNode(id);
    if (!node || node.kind !== "SoulEvaluation") throw new Error(`soul evaluation not found: ${id}`);
    return node.data as unknown as EvaluationShape;
  };
  const baseEvals = baseIds.map(readEval);
  const candEvals = candIds.map(readEval);
  const expectedDigest = evalDigest(baseEvals[0]!);
  const expectedKeys = baseEvals[0]!.criteria.map((c) => c.key).sort().join("\0");
  const reasons: string[] = [];
  for (let i = 0; i < baseEvals.length; i += 1) {
    const b = baseEvals[i]!;
    const c = candEvals[i]!;
    if (evalDigest(b) !== expectedDigest || evalDigest(c) !== expectedDigest) reasons.push(`pair ${i}: resolved soul context digest mismatch`);
    if (b.criteria.map((x) => x.key).sort().join("\0") !== expectedKeys || c.criteria.map((x) => x.key).sort().join("\0") !== expectedKeys) reasons.push(`pair ${i}: criterion key set mismatch`);
  }
  if (reasons.length > 0) {
    return {
      comparable: false, incomparabilityReasons: reasons, corpusSize: baseEvals.length, contextDigest: null,
      baselineScore: 0, candidateScore: 0, retentionRatio: 0, minimumRetention, passed: false,
      regressions: [], criticalRegressions: [], requiredRegressions: [], improvements: [],
      summary: `INCOMPARABLE (${reasons.join("; ")})`,
    };
  }
  const regressions: SoulRetentionDelta[] = [];
  const improvements: SoulRetentionDelta[] = [];
  for (let i = 0; i < baseEvals.length; i += 1) {
    const b = baseEvals[i]!;
    const c = candEvals[i]!;
    const cMap = new Map(c.criteria.map((item) => [item.key, item]));
    for (const bc of b.criteria) {
      const cc = cMap.get(bc.key)!;
      const d = RANK[cc.effectiveStatus] - RANK[bc.effectiveStatus];
      if (d < 0) regressions.push({ evaluationIndex: i, subjectId: c.subjectId, criterionKey: bc.key, severity: bc.severity, required: bc.required, baselineStatus: bc.effectiveStatus, candidateStatus: cc.effectiveStatus });
      else if (d > 0) improvements.push({ evaluationIndex: i, subjectId: c.subjectId, criterionKey: bc.key, severity: bc.severity, required: bc.required, baselineStatus: bc.effectiveStatus, candidateStatus: cc.effectiveStatus });
    }
  }
  const baselineScore = baseEvals.reduce((sum, e) => sum + e.score, 0) / baseEvals.length;
  const candidateScore = candEvals.reduce((sum, e) => sum + e.score, 0) / candEvals.length;
  const retentionRatio = baselineScore === 0 ? (candidateScore >= 0 ? 1 : 0) : candidateScore / baselineScore;
  const criticalRegressions = regressions.filter((r) => r.severity === "critical");
  const requiredRegressions = regressions.filter((r) => r.required);
  const passed = criticalRegressions.length === 0 && requiredRegressions.length === 0 && retentionRatio >= minimumRetention;
  const summary = `${passed ? "PASSED" : "FAILED"} retention=${retentionRatio.toFixed(3)} (min ${minimumRetention.toFixed(2)}, baseline ${baselineScore.toFixed(3)} -> candidate ${candidateScore.toFixed(3)}, corpus=${baseEvals.length}, regressions=${regressions.length}, critical=${criticalRegressions.length}, required=${requiredRegressions.length})`;
  return { comparable: true, incomparabilityReasons: [], corpusSize: baseEvals.length, contextDigest: expectedDigest, baselineScore, candidateScore, retentionRatio, minimumRetention, passed, regressions, criticalRegressions, requiredRegressions, improvements, summary };
}
