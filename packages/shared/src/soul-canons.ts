/**
 * Versioned soul canons with evidence-required criteria (row 2962, specs/soul-canons.md). A soul is how work is judged in
 * a domain or project: modules of principles, rejected failure patterns and weighted criteria. Each published version is
 * immutable and content-addressed; a project mounts souls; an evaluation scores the work against the mounted versions.
 * The rule that matters: a criterion that requires evidence can only pass with enough **verified** evidence of an allowed
 * kind, so a model that says "pass" without proof gets "unknown", and a required unknown or a failing required criterion
 * keeps the evaluation from passing. Souls hold no project facts. Ported by design from an earlier project by the same author
 * `souls.py` (MIT, owner-authored); the code is Orvlet's, and compare/retention reports are not ported. Pure over `GraphMemory`.
 */
import { createHash } from "node:crypto";
import { GraphMemory, type GraphNode, type Writer } from "./graph-memory.js";

export const SOUL_SCHEMA_VERSION = 1;
export const CRITERION_STATUSES = ["pass", "warn", "fail", "unknown", "not_applicable"] as const;
export type CriterionStatus = (typeof CRITERION_STATUSES)[number];
export const CRITERION_SEVERITIES = ["info", "warning", "error", "critical"] as const;
export const REVISION_BINDING_KINDS = ["commit_sha", "snapshot_fingerprint", "document_version", "artifact_digest", "candidate_digest"] as const;
export type RevisionBindingKind = (typeof REVISION_BINDING_KINDS)[number];
const SLUG = /^[a-z0-9][a-z0-9-]{0,63}$/u;
const SEMVER = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u;
const SCORE: Record<CriterionStatus, number> = { pass: 1, warn: 0.5, fail: 0, unknown: 0, not_applicable: 0 };

export interface CandidateRevisionBinding { value: string; kind?: RevisionBindingKind }
export interface CriterionInput {
  id: string; title?: string; description?: string; weight?: number; required?: boolean; severity?: (typeof CRITERION_SEVERITIES)[number];
  evidenceRequired?: boolean; minimumVerifiedEvidence?: number; evidenceKinds?: readonly string[]; allowNotApplicable?: boolean;
  revisionBindingRequired?: boolean; revisionBindingKinds?: readonly RevisionBindingKind[];
}
export interface ModuleInput { id: string; title?: string; description?: string; principles?: readonly string[]; failurePatterns?: readonly string[]; criteria?: readonly CriterionInput[] }
export interface CanonInput { description?: string; passThreshold?: number; modules: readonly ModuleInput[] }
export interface Criterion {
  id: string; key: string; title: string; description: string; weight: number; required: boolean; severity: string;
  evidenceRequired: boolean; minimumVerifiedEvidence: number; evidenceKinds: string[]; allowNotApplicable: boolean;
  revisionBindingRequired?: boolean; revisionBindingKinds?: RevisionBindingKind[];
}
export interface SoulModule { id: string; title: string; description: string; principles: string[]; failurePatterns: string[]; criteria: Criterion[] }
export interface Canon { schemaVersion: number; description: string; passThreshold: number; modules: SoulModule[] }

const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
  if (value && typeof value === "object") return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${canonical((value as Record<string, unknown>)[key])}`).join(",")}}`;
  return JSON.stringify(value) ?? "null";
};
const digest = (value: unknown) => createHash("sha256").update(canonical(value)).digest("hex");
const slug = (value: string, label: string) => {
  const text = String(value ?? "").trim().toLowerCase();
  if (!SLUG.test(text)) throw new Error(`invalid ${label}: ${JSON.stringify(text)}`);
  return text;
};
const strings = (values: readonly string[] | undefined, label: string, limit = 200) => {
  const list = [...new Set((values ?? []).map((value) => String(value).trim()).filter(Boolean))];
  if (list.length > limit) throw new Error(`${label} has too many entries; maximum is ${limit}`);
  return list;
};

export function normalizeCanon(soulSlug: string, version: string, input: CanonInput): Canon {
  const passThreshold = input.passThreshold ?? 0.85;
  if (!Number.isFinite(passThreshold) || passThreshold < 0 || passThreshold > 1) throw new Error("soul passThreshold must be between 0 and 1");
  if (!Array.isArray(input.modules) || input.modules.length === 0) throw new Error("soul canon must contain at least one module");
  if (input.modules.length > 100) throw new Error("soul canon has too many modules; maximum is 100");
  const moduleIds = new Set<string>();
  const criterionIds = new Set<string>();
  const modules = input.modules.map((raw): SoulModule => {
    const id = slug(raw.id, "module id");
    if (moduleIds.has(id)) throw new Error(`duplicate soul module id: ${id}`);
    moduleIds.add(id);
    const criteria = (raw.criteria ?? []).map((item: CriterionInput): Criterion => {
      const criterionId = slug(item.id, "criterion id");
      if (criterionIds.has(criterionId)) throw new Error(`duplicate criterion id in soul version: ${criterionId}`);
      criterionIds.add(criterionId);
      if (criterionIds.size > 500) throw new Error("soul canon has too many criteria; maximum is 500");
      const severity = item.severity ?? "error";
      if (!CRITERION_SEVERITIES.includes(severity)) throw new Error(`invalid criterion severity: ${severity}`);
      const weight = item.weight ?? 1;
      if (!Number.isFinite(weight) || weight <= 0 || weight > 1000) throw new Error(`invalid criterion weight for ${criterionId}: ${weight}`);
      const evidenceRequired = item.evidenceRequired === true;
      const revisionBindingRequired = item.revisionBindingRequired === true;
      const rawBindingKinds = item.revisionBindingKinds ?? [];
      const bindingKinds: RevisionBindingKind[] = [];
      for (const rawKind of rawBindingKinds) {
        const kind = String(rawKind).trim() as RevisionBindingKind;
        if (!REVISION_BINDING_KINDS.includes(kind)) throw new Error(`invalid revisionBindingKind for ${criterionId}: ${String(rawKind)}`);
        if (!bindingKinds.includes(kind)) bindingKinds.push(kind);
      }
      let minimum = item.minimumVerifiedEvidence ?? (evidenceRequired || revisionBindingRequired ? 1 : 0);
      if (!Number.isInteger(minimum) || minimum < 0 || minimum > 100) throw new Error(`invalid minimumVerifiedEvidence for ${criterionId}: ${minimum}`);
      if ((evidenceRequired || revisionBindingRequired) && minimum === 0) minimum = 1;
      return {
        id: criterionId, key: `${soulSlug}@${version}/${criterionId}`, title: (item.title ?? criterionId.replace(/-/gu, " ")).trim(), description: (item.description ?? "").trim(),
        weight, required: item.required === true, severity, evidenceRequired, minimumVerifiedEvidence: minimum,
        evidenceKinds: strings(item.evidenceKinds, `evidence kinds for ${criterionId}`, 50), allowNotApplicable: item.allowNotApplicable === true,
        ...(revisionBindingRequired ? { revisionBindingRequired: true } : {}),
        ...(bindingKinds.length > 0 ? { revisionBindingKinds: bindingKinds } : {}),
      };
    });
    return {
      id, title: (raw.title ?? id.replace(/-/gu, " ")).trim(), description: (raw.description ?? "").trim(),
      principles: strings(raw.principles, `principles for ${id}`), failurePatterns: strings(raw.failurePatterns, `failure patterns for ${id}`), criteria,
    };
  });
  return { schemaVersion: SOUL_SCHEMA_VERSION, description: (input.description ?? "").trim(), passThreshold, modules };
}

const soulNodeId = (soulSlug: string) => `soul:${soulSlug}`;
const versionNodeId = (soulSlug: string, version: string) => `soul:${soulSlug}@${version}`;

export function createSoul(graph: GraphMemory, soulSlug: string, title: string, options: { description?: string; writer?: Writer } = {}): GraphNode {
  const id = soulNodeId(slug(soulSlug, "soul slug"));
  const existing = graph.getNode(id);
  if (existing && existing.kind !== "Soul") throw new Error(`soul id is already used by ${existing.kind}: ${id}`);
  return graph.upsertNode(id, "Soul", title.trim() || soulSlug, { slug: soulSlug, description: options.description ?? "" }, { writer: options.writer ?? "model", source: "soul-canons" });
}

/** Publishes an immutable version. The same content again is a no-op; different content under a published version is refused. */
export function publishSoulVersion(graph: GraphMemory, soulSlug: string, version: string, input: CanonInput, options: { writer?: Writer } = {}): { node: GraphNode; created: boolean } {
  const soulId = soulNodeId(slug(soulSlug, "soul slug"));
  if (!graph.getNode(soulId)) throw new Error(`soul not found: ${soulSlug}`);
  const semver = String(version).trim();
  if (!SEMVER.test(semver)) throw new Error(`invalid semantic version: ${JSON.stringify(semver)}`);
  const canon = normalizeCanon(soulSlug, semver, input);
  const hash = digest(canon);
  const id = versionNodeId(soulSlug, semver);
  const existing = graph.getNode(id);
  if (existing) {
    if (existing.data.digest === hash) return { node: existing, created: false };
    throw new Error(`soul version ${semver} is already published with different content; publish a new version`);
  }
  const meta = { writer: options.writer ?? "model", source: "soul-canons" };
  const node = graph.upsertNode(id, "SoulVersion", `${soulSlug} ${semver}`, { slug: soulSlug, version: semver, digest: hash, canon }, meta);
  graph.addEdge(soulId, "HAS_VERSION", id, {}, meta);
  return { node, created: true };
}

const semverKey = (version: string) => version.split(/[.-]/u).slice(0, 3).map(Number);
export function latestVersion(graph: GraphMemory, soulSlug: string): GraphNode | null {
  const edges = graph.explain(soulNodeId(soulSlug)).outgoing.filter((edge) => edge.rel === "HAS_VERSION");
  const versions = edges.map((edge) => graph.getNode(edge.dst)).filter((node): node is GraphNode => node !== null && !String(node.data.version).includes("-"));
  versions.sort((left, right) => {
    const a = semverKey(String(left.data.version));
    const b = semverKey(String(right.data.version));
    for (let index = 0; index < 3; index += 1) if (a[index] !== b[index]) return b[index]! - a[index]!;
    return 0;
  });
  return versions[0] ?? null;
}

export function mountSoul(
  graph: GraphMemory,
  targetId: string,
  soulSlug: string,
  options: { version?: string; required?: boolean; priority?: number; writer?: Writer } = {},
): void {
  if (!graph.getNode(targetId)) throw new Error(`mount target not found: ${targetId}`);
  const soulId = soulNodeId(soulSlug);
  if (!graph.getNode(soulId)) throw new Error(`soul not found: ${soulSlug}`);
  if (options.version && !graph.getNode(versionNodeId(soulSlug, options.version))) throw new Error(`soul version not found: ${soulSlug}@${options.version}`);
  const priority = options.priority ?? 100;
  if (!Number.isFinite(priority)) throw new Error(`invalid mount priority: ${priority}`);
  graph.addEdge(
    targetId,
    "MOUNTS_SOUL",
    soulId,
    { ...(options.version ? { version: options.version } : {}), required: options.required !== false, priority },
    { writer: options.writer ?? "model", source: "soul-canons" },
  );
}

export interface SoulMountOverride { soul: string; version?: string; required?: boolean; priority?: number }
export interface MountedSoulVersion { id: string; ref: string; slug: string; digest: string; priority: number; required: boolean; source: "project" | "session" | "override" }
export interface MountedCriterion extends Criterion { soulRef: string; moduleId: string; mountRequired: boolean; passThreshold: number }

function resolveMountEdge(graph: GraphMemory, soulSlug: string, versionOpt: unknown, requiredOpt: boolean, priorityOpt: unknown, source: "project" | "session" | "override") {
  const pinned = typeof versionOpt === "string" ? graph.getNode(versionNodeId(soulSlug, versionOpt)) : null;
  if (typeof versionOpt === "string" && !pinned) throw new Error(`soul version not found: ${soulSlug}@${versionOpt}`);
  const version = pinned ?? latestVersion(graph, soulSlug);
  if (!version) return null;
  return { version, priority: typeof priorityOpt === "number" ? priorityOpt : 100, required: requiredOpt, source };
}

/** The criteria in force for a target, with optional session mounts and inline overrides taking precedence per soul slug. */
export function mountedCriteria(
  graph: GraphMemory,
  targetId: string,
  options: { sessionId?: string; sessionOverrides?: readonly SoulMountOverride[] } = {},
): { versions: MountedSoulVersion[]; criteria: MountedCriterion[]; contextDigest: string; resolvedCanons: { ref: string; canon: Canon }[] } {
  const selected = new Map<string, { version: GraphNode; priority: number; required: boolean; source: "project" | "session" | "override" }>();
  for (const edge of graph.explain(targetId).outgoing.filter((entry) => entry.rel === "MOUNTS_SOUL")) {
    const soul = graph.getNode(edge.dst);
    if (!soul) continue;
    const soulSlug = String(soul.data.slug);
    const entry = resolveMountEdge(graph, soulSlug, edge.data.version, edge.data.required !== false, edge.data.priority, "project");
    if (entry) selected.set(soulSlug, entry);
  }
  if (options.sessionId) {
    for (const edge of graph.explain(options.sessionId).outgoing.filter((entry) => entry.rel === "MOUNTS_SOUL")) {
      const soul = graph.getNode(edge.dst);
      if (!soul) continue;
      const soulSlug = String(soul.data.slug);
      const entry = resolveMountEdge(graph, soulSlug, edge.data.version, edge.data.required !== false, edge.data.priority, "session");
      if (entry) selected.set(soulSlug, entry);
    }
  }
  for (const override of options.sessionOverrides ?? []) {
    const soulSlug = slug(override.soul, "soul slug");
    if (!graph.getNode(soulNodeId(soulSlug))) throw new Error(`soul not found: ${soulSlug}`);
    const entry = resolveMountEdge(graph, soulSlug, override.version, override.required !== false, override.priority ?? 10, "override");
    if (entry) selected.set(soulSlug, entry);
  }
  const ordered = [...selected.entries()].sort((a, b) => a[1].priority - b[1].priority || a[0].localeCompare(b[0]));
  const versions: MountedSoulVersion[] = [];
  const criteria: MountedCriterion[] = [];
  const resolvedCanons: { ref: string; canon: Canon }[] = [];
  for (const [soulSlug, entry] of ordered) {
    const canon = entry.version.data.canon as Canon;
    const ref = `${soulSlug}@${String(entry.version.data.version)}`;
    versions.push({ id: entry.version.id, ref, slug: soulSlug, digest: String(entry.version.data.digest), priority: entry.priority, required: entry.required, source: entry.source });
    resolvedCanons.push({ ref, canon });
    for (const module of canon.modules) for (const criterion of module.criteria) criteria.push({ ...criterion, soulRef: ref, moduleId: module.id, mountRequired: entry.required, passThreshold: canon.passThreshold });
  }
  const contextDigest = digest({ versions: versions.map((v) => ({ ref: v.ref, digest: v.digest, required: v.required })), criteria: criteria.map((c) => c.key) });
  return { versions, criteria, contextDigest, resolvedCanons };
}

export function resolveSoulContext(
  graph: GraphMemory,
  targetId: string,
  options: { sessionId?: string; sessionOverrides?: readonly SoulMountOverride[]; maxChars?: number } = {},
): { context: string; contextDigest: string; truncated: boolean; omittedItems: number; versions: MountedSoulVersion[]; criteria: MountedCriterion[] } {
  const maxChars = Math.max(64, Math.min(options.maxChars ?? 12_000, 100_000));
  const { versions, criteria, contextDigest, resolvedCanons } = mountedCriteria(graph, targetId, options);
  const lines: string[] = [`SOUL CONTEXT (${versions.length} souls, digest ${contextDigest.slice(0, 12)})`];
  for (const v of versions) lines.push(`- ${v.ref} [${v.source}${v.required ? ", required" : ", optional"}]`);
  for (const { ref, canon } of resolvedCanons) {
    for (const mod of canon.modules) {
      lines.push(`MODULE ${ref}/${mod.id}: ${mod.title}`);
      for (const p of mod.principles) lines.push(`  P: ${p}`);
      for (const fp of mod.failurePatterns) lines.push(`  F: ${fp}`);
      for (const c of mod.criteria) lines.push(`  C[${c.id} w=${c.weight}${c.required ? " req" : ""}${c.evidenceRequired ? " ev" : ""}]: ${c.title}`);
    }
  }
  let used = 0;
  const kept: string[] = [];
  let omittedItems = 0;
  for (const line of lines) {
    const cost = line.length + (kept.length > 0 ? 1 : 0);
    if (used + cost > maxChars) { omittedItems += 1; continue; }
    kept.push(line);
    used += cost;
  }
  return { context: kept.join("\n"), contextDigest, truncated: omittedItems > 0, omittedItems, versions, criteria };
}

export interface CriterionResult { criterion: string; status: CriterionStatus; notes?: string; evidenceIds?: readonly string[] }
export interface EvaluatedCriterion {
  key: string; title: string; severity: string; required: boolean; weight: number; requestedStatus: CriterionStatus; effectiveStatus: CriterionStatus;
  evidenceIds: string[]; verifiedEvidenceIds: string[]; matchedRevisionEvidenceIds?: string[]; missingEvidenceIds: string[]; downgradeReasons: string[]; notes: string;
}
export interface SoulEvaluation {
  subjectId: string; targetId: string; sessionId?: string; contextDigest: string;
  candidateRevision?: string; candidateRevisionKind?: RevisionBindingKind; gateId?: string; evidenceRefs?: string[];
  overallStatus: "passed" | "warning" | "incomplete" | "failed"; passed: boolean; score: number;
  hardFailures: string[]; requiredUnknown: string[]; warnings: string[]; criteria: EvaluatedCriterion[]; versions: MountedSoulVersion[]; id?: string;
}

const nonEmpty = (value: unknown): string | null => (typeof value === "string" && value.trim().length > 0 ? value.trim() : null);
const validKind = (raw: unknown): RevisionBindingKind | undefined => {
  const s = nonEmpty(raw);
  return s && REVISION_BINDING_KINDS.includes(s as RevisionBindingKind) ? (s as RevisionBindingKind) : undefined;
};

function normalizeCandidateRevision(explicit: string | CandidateRevisionBinding | undefined, subject: GraphNode): CandidateRevisionBinding | null {
  if (explicit !== undefined) {
    if (typeof explicit === "string") { const v = nonEmpty(explicit); return v ? { value: v } : null; }
    const v = nonEmpty(explicit.value);
    if (!v) return null;
    if (explicit.kind !== undefined && !REVISION_BINDING_KINDS.includes(explicit.kind)) throw new Error(`invalid candidateRevision kind: ${String(explicit.kind)}`);
    return explicit.kind ? { value: v, kind: explicit.kind } : { value: v };
  }
  const d = subject.data;
  const rawRev = nonEmpty(d.candidateRevision ?? d.candidate_revision);
  if (rawRev) {
    const kind = validKind(d.candidateRevisionKind ?? d.candidate_revision_kind ?? d.revisionBindingKind);
    return kind ? { value: rawRev, kind } : { value: rawRev };
  }
  const pairs: [RevisionBindingKind, unknown][] = [
    ["candidate_digest", d.candidateDigest ?? d.candidate_digest],
    ["snapshot_fingerprint", d.snapshotFingerprint ?? d.snapshot_fingerprint ?? d.snapshotDigest ?? d.snapshot_digest],
    ["document_version", d.documentVersion ?? d.document_version],
    ["artifact_digest", d.artifactDigest ?? d.artifact_digest],
    ["commit_sha", d.commitSha ?? d.commit_sha ?? d.headSha ?? d.head_sha],
  ];
  for (const [kind, raw] of pairs) { const v = nonEmpty(raw); if (v) return { value: v, kind }; }
  if (subject.kind === "RepositorySnapshot") {
    const snapDigest = nonEmpty((d.snapshot as { digest?: unknown } | undefined)?.digest);
    if (snapDigest) return { value: snapDigest, kind: "snapshot_fingerprint" };
  }
  const sha = nonEmpty(subject.sourceSha);
  return sha ? { value: sha, kind: subject.kind === "RepositorySnapshot" ? "snapshot_fingerprint" : "commit_sha" } : null;
}

function evidenceMatchesCandidateRevision(node: GraphNode, candidate: CandidateRevisionBinding, allowedKinds: readonly RevisionBindingKind[] | undefined): boolean {
  const bindings: { kind: RevisionBindingKind; value: string }[] = [];
  const push = (kind: RevisionBindingKind, raw: unknown) => { const v = nonEmpty(raw); if (v) bindings.push({ kind, value: v }); };
  const d = node.data;
  push("commit_sha", d.commitSha ?? d.commit_sha ?? d.headSha ?? d.head_sha ?? d.validatedSha ?? d.validated_sha);
  push("snapshot_fingerprint", d.snapshotFingerprint ?? d.snapshot_fingerprint ?? d.snapshotDigest ?? d.snapshot_digest);
  push("document_version", d.documentVersion ?? d.document_version);
  push("artifact_digest", d.artifactDigest ?? d.artifact_digest);
  push("candidate_digest", d.candidateDigest ?? d.candidate_digest);
  if (node.kind === "RepositorySnapshot") push("snapshot_fingerprint", (d.snapshot as { digest?: unknown } | undefined)?.digest);
  const rawCand = d.candidateRevision ?? d.candidate_revision;
  if (typeof rawCand === "string") push(validKind(d.revisionBindingKind ?? d.candidateRevisionKind ?? d.candidate_revision_kind) ?? "candidate_digest", rawCand);
  else if (rawCand && typeof rawCand === "object") { const o = rawCand as { value?: unknown; kind?: unknown }; push(validKind(o.kind) ?? "candidate_digest", o.value); }
  const sha = nonEmpty(node.sourceSha);
  if (sha) push(validKind(d.revisionBindingKind ?? d.candidateRevisionKind ?? d.candidate_revision_kind) ?? (node.kind === "RepositorySnapshot" ? "snapshot_fingerprint" : node.kind === "Artifact" ? "artifact_digest" : "commit_sha"), sha);
  return bindings.some((b) => b.value === candidate.value && (!candidate.kind || b.kind === candidate.kind) && (!allowedKinds?.length || allowedKinds.includes(b.kind)));
}

/** Scores the subject against the target's mounted souls (with optional session overrides and candidate-revision binding). */
export function evaluateAgainstSoul(
  graph: GraphMemory,
  subjectId: string,
  targetId: string,
  results: readonly CriterionResult[],
  options: { persist?: boolean; writer?: Writer; evaluationId?: string; sessionId?: string; sessionOverrides?: readonly SoulMountOverride[]; candidateRevision?: string | CandidateRevisionBinding; gateId?: string; resumeFromEvaluationId?: string } = {},
): SoulEvaluation {
  const subject = graph.getNode(subjectId);
  if (!subject) throw new Error(`evaluation subject not found: ${subjectId}`);
  const { versions, criteria, contextDigest } = mountedCriteria(graph, targetId, { ...(options.sessionId ? { sessionId: options.sessionId } : {}), ...(options.sessionOverrides ? { sessionOverrides: options.sessionOverrides } : {}) });
  if (criteria.length === 0) throw new Error(`no soul is mounted on ${targetId}`);
  const candidate = normalizeCandidateRevision(options.candidateRevision, subject);
  const byKey = new Map(criteria.map((criterion) => [criterion.key, criterion]));
  const provided = new Map<string, CriterionResult>();
  if (options.resumeFromEvaluationId) {
    const priorNode = graph.getNode(options.resumeFromEvaluationId);
    if (!priorNode || priorNode.kind !== "SoulEvaluation") throw new Error(`prior soul evaluation not found: ${options.resumeFromEvaluationId}`);
    const prior = priorNode.data as Partial<SoulEvaluation>;
    if (prior.contextDigest === contextDigest && Array.isArray(prior.criteria)) {
      for (const item of prior.criteria) if (byKey.has(item.key)) provided.set(item.key, { criterion: item.key, status: item.requestedStatus, notes: item.notes, evidenceIds: item.evidenceIds });
    }
  }
  const seenExplicit = new Set<string>();
  for (const result of results) {
    const wanted = String(result.criterion ?? "").trim();
    const matches = byKey.has(wanted) ? [wanted] : criteria.filter((criterion) => criterion.id === wanted).map((criterion) => criterion.key);
    if (matches.length !== 1) throw new Error(`unknown or ambiguous soul criterion: ${wanted}`);
    if (seenExplicit.has(matches[0]!)) throw new Error(`duplicate soul evaluation result: ${matches[0]}`);
    if (!CRITERION_STATUSES.includes(result.status)) throw new Error(`invalid criterion status for ${matches[0]}: ${result.status}`);
    seenExplicit.add(matches[0]!);
    provided.set(matches[0]!, result);
  }
  let total = 0;
  let earned = 0;
  const evaluated: EvaluatedCriterion[] = [];
  const hardFailures: string[] = [];
  const requiredUnknown: string[] = [];
  const warnings: string[] = [];
  const cited = new Set<string>();
  const perSoul = new Map<string, { total: number; earned: number; hard: number; unknown: number; warn: number; required: boolean; threshold: number }>();
  for (const criterion of criteria) {
    const result = provided.get(criterion.key) ?? { criterion: criterion.key, status: "unknown" as const, notes: "criterion was not evaluated" };
    const evidenceIds = [...new Set(result.evidenceIds ?? [])];
    const nodes = evidenceIds.map((id) => graph.getNode(id));
    const missing = evidenceIds.filter((_, index) => nodes[index] === null);
    for (const id of evidenceIds) if (graph.getNode(id)) cited.add(id);
    const verified = nodes.filter((node): node is GraphNode => node !== null && node.verified && (criterion.evidenceKinds.length === 0 || criterion.evidenceKinds.includes(node.kind)));
    const revisionMatched = criterion.revisionBindingRequired && candidate ? verified.filter((node) => evidenceMatchesCandidateRevision(node, candidate, criterion.revisionBindingKinds)) : [];
    let effective = result.status;
    const reasons: string[] = [];
    if (result.status === "pass" && (criterion.evidenceRequired || criterion.revisionBindingRequired) && verified.length < criterion.minimumVerifiedEvidence) { effective = "unknown"; reasons.push("verified_evidence_missing"); }
    if (result.status === "pass" && criterion.revisionBindingRequired) {
      if (!candidate) { effective = "unknown"; reasons.push("candidate_revision_missing"); }
      else if (criterion.revisionBindingKinds?.length && candidate.kind && !criterion.revisionBindingKinds.includes(candidate.kind)) { effective = "unknown"; reasons.push("candidate_revision_mismatch"); }
      else if (revisionMatched.length < Math.max(1, criterion.minimumVerifiedEvidence)) { effective = "unknown"; if (verified.length >= Math.max(1, criterion.minimumVerifiedEvidence)) reasons.push("candidate_revision_mismatch"); }
    }
    if (result.status === "not_applicable" && !criterion.allowNotApplicable) { effective = "unknown"; reasons.push("not_applicable_not_allowed"); }
    if (missing.length > 0) reasons.push("evidence_reference_missing");
    const required = criterion.required && criterion.mountRequired;
    if (effective !== "not_applicable") { total += criterion.weight; earned += criterion.weight * SCORE[effective]; }
    const soul = perSoul.get(criterion.soulRef) ?? { total: 0, earned: 0, hard: 0, unknown: 0, warn: 0, required: criterion.mountRequired, threshold: criterion.passThreshold };
    perSoul.set(criterion.soulRef, soul);
    if (effective !== "not_applicable") { soul.total += criterion.weight; soul.earned += criterion.weight * SCORE[effective]; }
    if (effective === "fail" && (required || criterion.severity === "critical")) { hardFailures.push(criterion.key); soul.hard += 1; }
    else if (effective === "unknown" && required) { requiredUnknown.push(criterion.key); soul.unknown += 1; }
    else if (effective === "warn") { warnings.push(criterion.key); soul.warn += 1; }
    evaluated.push({ key: criterion.key, title: criterion.title, severity: criterion.severity, required, weight: criterion.weight, requestedStatus: result.status, effectiveStatus: effective, evidenceIds, verifiedEvidenceIds: verified.map((node) => node.id), ...(criterion.revisionBindingRequired ? { matchedRevisionEvidenceIds: revisionMatched.map((node) => node.id) } : {}), missingEvidenceIds: missing, downgradeReasons: reasons, notes: (result.notes ?? "").trim() });
  }
  const soulStatuses = [...perSoul.values()].map((soul) => ({ required: soul.required, status: soul.hard > 0 ? "failed" : soul.unknown > 0 ? "incomplete" : soul.warn > 0 || (soul.total ? soul.earned / soul.total : 0) < soul.threshold ? "warning" : "passed" }));
  const requiredSouls = soulStatuses.filter((soul) => soul.required);
  const overallStatus = requiredSouls.some((soul) => soul.status === "failed") || hardFailures.length > 0 ? "failed"
    : requiredSouls.some((soul) => soul.status === "incomplete") || requiredUnknown.length > 0 ? "incomplete"
      : soulStatuses.some((soul) => soul.status !== "passed") ? "warning" : "passed";
  const evidenceRefs = [...cited].sort();
  const gateId = nonEmpty(options.gateId);
  const evaluation: SoulEvaluation = {
    subjectId, targetId, ...(options.sessionId ? { sessionId: options.sessionId } : {}), contextDigest,
    ...(candidate ? { candidateRevision: candidate.value, ...(candidate.kind ? { candidateRevisionKind: candidate.kind } : {}) } : {}),
    ...(gateId ? { gateId } : {}), ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    overallStatus, passed: overallStatus === "passed", score: total ? earned / total : 0, hardFailures, requiredUnknown, warnings, criteria: evaluated, versions,
  };
  if (options.persist !== false) {
    const id = options.evaluationId ?? `soul-evaluation:${digest([subjectId, targetId, options.sessionId ?? null, candidate ?? null, gateId ?? null, versions, evaluated, graph.size]).slice(0, 20)}`;
    const meta = { writer: options.writer ?? "model", source: "soul-canons" };
    graph.upsertNode(id, "SoulEvaluation", `Soul evaluation of ${subject.label}`, { ...evaluation }, meta);
    graph.addEdge(subjectId, "EVALUATED_BY_SOUL", id, {}, meta);
    for (const version of versions) graph.addEdge(id, "USES_SOUL_VERSION", version.id, {}, meta);
    for (const evidenceId of evidenceRefs) graph.addEdge(id, "CITES_EVIDENCE", evidenceId, {}, meta);
    evaluation.id = id;
  }
  return evaluation;
}

export {
  buildSoulRetentionReport,
  compareSoulVersions,
  type SoulRetentionDelta,
  type SoulRetentionReport,
  type SoulVersionComparison,
} from "./soul-canon-reports.js";
