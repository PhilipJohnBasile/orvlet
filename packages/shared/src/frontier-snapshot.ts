/**
 * Frontier snapshot qualification gate (row 1594,
 * specs/predictive-router-and-harness-rows1594-1596.md): a dated snapshot candidate counts as
 * qualified only when the capability registry holds an exact-revision entry for it. Trending
 * and download signals never qualify a candidate.
 */
import { z } from "zod";
import { adaptiveModelKey } from "./adaptive-routing.js";
import type { CapabilityRegistryEntry } from "./predictive-routing.js";
import {
  deriveRegistryEntries,
  qualificationDerivationContext,
  type QualificationCandidate,
  type QualificationReceipt,
} from "./qualification-receipt.js";

// ── Snapshot qualification (row 1594) ──

export const frontierSnapshotSchema = z
  .object({
    snapshotDate: z.string().min(1),
    openWeightCandidates: z.array(z.object({ id: z.string().min(1) }).passthrough()),
    hostedCandidates: z.array(z.object({ family: z.string().min(1) }).passthrough()),
  })
  .passthrough();

export interface SnapshotCandidateStatus {
  candidate: string;
  status: "qualified" | "unverified";
  /** Registry model key when qualified. */
  modelKey?: string;
  /** What is missing when unverified. */
  missing: string[];
}

/**
 * A snapshot candidate is qualified only when a registry entry names it (by model id, or by
 * `provider/model` in the candidate id) at an exact revision with a primary source. Trending or
 * download signals never qualify a candidate.
 */
export function snapshotQualificationReport(
  snapshot: unknown,
  registry: ReadonlyMap<string, CapabilityRegistryEntry>,
): SnapshotCandidateStatus[] {
  const parsed = frontierSnapshotSchema.parse(snapshot);
  const byModelId = new Map<string, CapabilityRegistryEntry>();
  for (const entry of registry.values()) byModelId.set(entry.model.modelId, entry);
  const report = (candidate: string): SnapshotCandidateStatus => {
    const entry =
      registry.get(candidate) ??
      byModelId.get(candidate) ??
      byModelId.get(candidate.split("/").at(-1) ?? candidate);
    if (!entry) {
      return {
        candidate,
        status: "unverified",
        missing: ["exact revision", "primary source", "local qualification receipt"],
      };
    }
    return { candidate, status: "qualified", modelKey: adaptiveModelKey(entry.model), missing: [] };
  };
  return [
    ...parsed.openWeightCandidates.map((entry) => report(entry.id)),
    ...parsed.hostedCandidates.map((entry) => report(entry.family)),
  ];
}

// ── Dated snapshot coverage (row 1594, "Dated snapshot refresh and coverage") ──

const CHAT_PIPELINES = new Set(["text-generation", "image-text-to-text"]);
const EMBEDDING_PIPELINES = new Set(["feature-extraction", "sentence-similarity"]);

export const SNAPSHOT_COVERAGE_STATUSES = [
  "qualified-local",
  "qualified-local-quantized",
  "measured-not-qualified",
  "present-not-run",
  "present-other-revision",
  "downloadable-not-present",
  "runtime-unsupported",
  "exceeds-local-memory",
  "embedding-lane",
  "other-lane",
  "unresolved",
  "hosted-no-configured-provider",
  "hosted-configured-unverified",
] as const;
export type SnapshotCoverageStatus = (typeof SNAPSHOT_COVERAGE_STATUSES)[number];

export const frontierSnapshotV2Schema = z
  .object({
    snapshotDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u),
    schemaVersion: z.literal(2),
    openWeightCandidates: z.array(
      z
        .object({
          id: z.string().min(1),
          revision: z.string().regex(/^[0-9a-f]{40}$/u).optional(),
          pipelineTag: z.string().optional(),
          license: z.string().optional(),
          weightBytes: z.number().nonnegative().optional(),
          weightFormats: z.array(z.string()).optional(),
          modelType: z.string().optional(),
          contextWindow: z.number().int().positive().optional(),
          chatTemplateDeclaresTools: z.boolean().nullable().optional(),
          error: z.string().optional(),
        })
        .passthrough(),
    ),
    hostedCandidates: z.array(
      z
        .object({
          family: z.string().min(1),
          providerTemplates: z.array(z.string().min(1)).default([]),
          documentedModelIds: z.array(z.string()).default([]),
          httpStatus: z.number().int().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough();

export interface SnapshotCoverageRoute {
  lane: "mlx-lm" | "ollama";
  /** Catalog provider family and model id the user would configure to run this route. */
  providerFamily: string;
  modelId: string;
  /** Local content revision of the measured artifact. */
  revision: string;
  receiptRunDate: string;
  ttftMs?: number;
  outputTokensPerSecond?: number;
  supportsTools: boolean;
  quality?: Partial<Record<string, number>>;
}

export interface SnapshotCoverageRow {
  candidate: string;
  kind: "open-weight" | "hosted";
  status: SnapshotCoverageStatus;
  revision?: string;
  route?: SnapshotCoverageRoute;
  evidence: string[];
}

export interface SnapshotCoverageInput {
  snapshot: unknown;
  /** Already-validated qualification receipts (any order; later run dates win per artifact). */
  receipts: readonly QualificationReceipt[];
  /** Model types the local mlx-lm lane can load. */
  mlxModelTypes: readonly string[];
  ramBytes: number;
  /** Fraction of unified memory a full-precision checkpoint may occupy (default 0.75). */
  memoryFraction?: number;
  /** The user's configured providers: ids, template ids and enabled flags only. */
  configuredProviders: readonly { providerId: string; templateId?: string; enabled: boolean }[];
}

interface ReceiptCandidateRef {
  receipt: QualificationReceipt;
  candidate: QualificationCandidate;
}

function routeFor(ref: ReceiptCandidateRef): SnapshotCoverageRoute | undefined {
  const entry = deriveRegistryEntries([ref.candidate], ref.receipt.runDate, qualificationDerivationContext(ref.receipt))[0];
  if (!entry) return undefined;
  const binding = entry.catalogBindings?.[0];
  return {
    lane: ref.candidate.lane ?? "mlx-lm",
    providerFamily: binding?.providerFamily ?? entry.model.providerId,
    modelId: binding?.modelId ?? entry.model.modelId,
    revision: entry.revision,
    receiptRunDate: ref.receipt.runDate,
    ...(entry.measured?.ttftMs !== undefined ? { ttftMs: entry.measured.ttftMs } : {}),
    ...(entry.measured?.outputTokensPerSecond !== undefined
      ? { outputTokensPerSecond: entry.measured.outputTokensPerSecond }
      : {}),
    supportsTools: entry.supportsTools,
    ...(entry.quality ? { quality: entry.quality } : {}),
  };
}

/**
 * Classifies every dated snapshot candidate against local qualification receipts, the local
 * runtime, the machine's memory and the user's configured providers. Pure. Only
 * `qualified-local` (exact upstream commit) and `qualified-local-quantized` (a quantized build
 * whose own metadata names this repository) carry a route; nothing else is a support claim.
 */
export function snapshotCoverageReport(input: SnapshotCoverageInput): {
  snapshotDate: string;
  rows: SnapshotCoverageRow[];
  summary: Partial<Record<SnapshotCoverageStatus, number>>;
} {
  const snapshot = frontierSnapshotV2Schema.parse(input.snapshot);
  const receipts = [...input.receipts].sort((a, b) => (a.runDate < b.runDate ? -1 : a.runDate > b.runDate ? 1 : 0));
  const byUpstream = new Map<string, ReceiptCandidateRef[]>();
  const byRepository = new Map<string, ReceiptCandidateRef[]>();
  const byParent = new Map<string, ReceiptCandidateRef[]>();
  const push = (map: Map<string, ReceiptCandidateRef[]>, key: string, ref: ReceiptCandidateRef) =>
    map.set(key, [...(map.get(key) ?? []), ref]);
  for (const receipt of receipts) {
    for (const candidate of receipt.candidates) {
      const ref = { receipt, candidate };
      if (candidate.lane === "ollama") {
        if (candidate.ollama?.parentModel) push(byParent, candidate.ollama.parentModel, ref);
        continue;
      }
      if (candidate.upstream) {
        push(byUpstream, `${candidate.upstream.repository}@${candidate.upstream.commit}`, ref);
      }
      push(byRepository, candidate.candidateId, ref);
    }
  }
  const latest = (refs: ReceiptCandidateRef[] | undefined) => refs?.at(-1);
  const mlxTypes = new Set(input.mlxModelTypes);
  const memoryBound = input.ramBytes * (input.memoryFraction ?? 0.75);
  const rows: SnapshotCoverageRow[] = [];

  for (const candidate of snapshot.openWeightCandidates) {
    const base = { candidate: candidate.id, kind: "open-weight" as const, ...(candidate.revision ? { revision: candidate.revision } : {}) };
    if (candidate.error || !candidate.revision) {
      rows.push({ ...base, status: "unresolved", evidence: [candidate.error ?? "no upstream revision recorded"] });
      continue;
    }
    const exact = latest(byUpstream.get(`${candidate.id}@${candidate.revision}`));
    if (exact) {
      const route = exact.candidate.status === "qualified" ? routeFor(exact) : undefined;
      if (route) {
        rows.push({ ...base, status: "qualified-local", route, evidence: [`receipt ${exact.receipt.runDate}: ${exact.candidate.reasons.join("; ")}`] });
      } else if (exact.candidate.status === "not-run") {
        rows.push({ ...base, status: "present-not-run", evidence: exact.candidate.reasons });
      } else {
        rows.push({ ...base, status: "measured-not-qualified", evidence: exact.candidate.reasons });
      }
      continue;
    }
    const quantized = latest(byParent.get(candidate.id)?.filter((ref) => ref.candidate.status === "qualified"));
    const quantizedRoute = quantized ? routeFor(quantized) : undefined;
    if (quantized && quantizedRoute) {
      rows.push({
        ...base,
        status: "qualified-local-quantized",
        route: quantizedRoute,
        evidence: [
          `Ollama build ${quantized.candidate.localDirName} (${quantized.candidate.ollama?.quantization ?? "quantized"}) names this repository as its base model; it is not the exact upstream revision`,
        ],
      });
      continue;
    }
    const sameRepo = latest(byRepository.get(candidate.id));
    if (sameRepo) {
      rows.push({
        ...base,
        status: "present-other-revision",
        evidence: [
          sameRepo.candidate.upstream
            ? `local checkpoint is upstream commit ${sameRepo.candidate.upstream.commit}, not ${candidate.revision}`
            : "local checkpoint has no recorded upstream commit, so it cannot be tied to this revision",
        ],
      });
      continue;
    }
    const pipeline = candidate.pipelineTag ?? "unstated";
    if (EMBEDDING_PIPELINES.has(pipeline)) {
      rows.push({ ...base, status: "embedding-lane", evidence: [`pipeline ${pipeline}: not a chat model; no chat lane probes it`] });
      continue;
    }
    if (!CHAT_PIPELINES.has(pipeline)) {
      rows.push({ ...base, status: "other-lane", evidence: [`pipeline ${pipeline}: outside the chat qualification lanes`] });
      continue;
    }
    if ((candidate.weightBytes ?? 0) > memoryBound) {
      rows.push({
        ...base,
        status: "exceeds-local-memory",
        evidence: [`${((candidate.weightBytes ?? 0) / 1e9).toFixed(1)} GB of weights > ${(memoryBound / 1e9).toFixed(1)} GB (${Math.round((input.memoryFraction ?? 0.75) * 100)}% of unified memory)`],
      });
      continue;
    }
    if (!candidate.modelType || !mlxTypes.has(candidate.modelType)) {
      rows.push({ ...base, status: "runtime-unsupported", evidence: [`model_type ${candidate.modelType ?? "unstated"} is not loadable by the local mlx-lm lane`] });
      continue;
    }
    rows.push({ ...base, status: "downloadable-not-present", evidence: [`fits memory and model_type ${candidate.modelType} loads in mlx-lm; not on disk at this revision`] });
  }

  // Name-only hint (never a status change): a qualified Ollama library build whose name and tag
  // match the candidate's repository name, but whose artifact does not name its upstream.
  const qualifiedOllama = receipts.flatMap((receipt) =>
    receipt.candidates.filter((candidate) => candidate.lane === "ollama" && candidate.status === "qualified"),
  );
  for (const row of rows) {
    if (row.kind !== "open-weight" || row.route) continue;
    const repoName = (row.candidate.split("/").at(-1) ?? "").toLowerCase();
    for (const candidate of qualifiedOllama) {
      const [library, tag = ""] = candidate.localDirName.toLowerCase().split(":");
      if (!library || !tag || candidate.ollama?.parentModel) continue;
      if (repoName === `${library}-${tag}`) {
        row.evidence.push(
          `name match only: Ollama library build ${candidate.localDirName} qualified locally, but its artifact does not name an upstream repository or revision, so it is not counted as this candidate`,
        );
      }
    }
  }

  for (const hosted of snapshot.hostedCandidates) {
    const configured = input.configuredProviders.filter(
      (provider) => provider.enabled && provider.templateId !== undefined && hosted.providerTemplates.includes(provider.templateId),
    );
    rows.push({
      candidate: hosted.family,
      kind: "hosted",
      status: configured.length > 0 ? "hosted-configured-unverified" : "hosted-no-configured-provider",
      evidence: [
        `${hosted.documentedModelIds.length} model ids on the provider's own page${hosted.httpStatus ? ` (HTTP ${hosted.httpStatus})` : ""}`,
        configured.length > 0
          ? `enabled provider(s) ${configured.map((provider) => provider.providerId).join(", ")}; access is not verified by this report`
          : `no enabled provider from template(s) ${hosted.providerTemplates.join(", ") || "none"}; the user would add one with their own credentials`,
      ],
    });
  }

  const summary: Partial<Record<SnapshotCoverageStatus, number>> = {};
  for (const row of rows) summary[row.status] = (summary[row.status] ?? 0) + 1;
  return { snapshotDate: snapshot.snapshotDate, rows, summary };
}
