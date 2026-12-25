/**
 * Local qualification receipts (row 1594, specs/predictive-router-and-harness-rows1594-1596.md):
 * the receipt schema for the offline qualification runner, the canonical JSON form used for
 * content hashing, and the pure gate that derives capability-registry entries from measured
 * probe results. Pure: no I/O, clock or randomness — the runner script supplies measurements
 * and the run date; this module only judges them. Tool support and quality are claimed only
 * from the bounded tool probe and the versioned quality suite, never from anything else.
 */
import { z } from "zod";
import { adaptiveModelKey } from "./adaptive-routing.js";
import { QUALITY_PROBE_CLASSES, QUALITY_PROBE_SUITE_IDS } from "./qualification-quality-suite.js";
import { qualityProbeSchema, toolsProbeSchema } from "./qualification-probe-schemas.js";
import {
  capabilityRegistryEntrySchema,
  PREDICTIVE_ROUTING_MAX_REGISTRY_ENTRIES,
  type CapabilityRegistryEntry,
  type PredictiveRoutingSetting,
} from "./predictive-routing.js";

export const QUALIFICATION_MIN_STREAM_TOKENS = 8;
export const QUALIFICATION_PROBE_KIND = "fixed-counting-speed-probe-v1" as const;
export const QUALIFICATION_TOOL_PROBE_KIND = "single-function-get-weather-v1" as const;
export const QUALIFICATION_LANES = ["mlx-lm", "ollama"] as const;
export type QualificationLane = (typeof QUALIFICATION_LANES)[number];
/** Catalog provider family that serves checkpoints under the Orvlet Engine models folder. */
export const ORVLET_ENGINE_PROVIDER_FAMILY = "orvlet-engine";
export const OLLAMA_PROVIDER_FAMILY = "ollama";

const sha256RevisionSchema = z
  .string()
  .regex(/^sha256:[0-9a-f]{64}$/u, "Use a content revision such as sha256:<64 hex>");
const reasonSchema = z.string().trim().min(1).max(500);

export const qualificationProbeStatusSchema = z.enum(["pass", "fail", "not-run"]);
export type QualificationProbeStatus = z.infer<typeof qualificationProbeStatusSchema>;

const loadProbeSchema = z
  .object({
    status: qualificationProbeStatusSchema,
    loadMs: z.number().positive().optional(),
    reason: reasonSchema.optional(),
  })
  .strict();
const streamProbeSchema = z
  .object({
    status: qualificationProbeStatusSchema,
    ttftMs: z.number().positive().optional(),
    outputTokensPerSecond: z.number().positive().optional(),
    generationTokens: z.number().int().nonnegative().optional(),
    promptTokens: z.number().int().positive().optional(),
    finishReason: z.string().trim().min(1).max(50).optional(),
    outputTextSha256: z
      .string()
      .regex(/^[0-9a-f]{64}$/u)
      .optional(),
    reason: reasonSchema.optional(),
  })
  .strict();
const cancelProbeSchema = z
  .object({
    status: qualificationProbeStatusSchema,
    responsesBeforeCancel: z.number().int().nonnegative().optional(),
    elapsedMs: z.number().positive().optional(),
    reason: reasonSchema.optional(),
  })
  .strict();
const memoryProbeSchema = z
  .object({
    status: qualificationProbeStatusSchema,
    peakMemoryBytes: z.number().int().positive().optional(),
    reason: reasonSchema.optional(),
  })
  .strict();
export const qualificationCandidateSchema = z
  .object({
    /** Repository id derived from the local directory name, e.g. `mlx-community/Qwen3-0.6B-4bit`. */
    candidateId: z.string().trim().min(1).max(400),
    /** Directory name under the models root, exactly as found on disk (Ollama lane: `name:tag`). */
    localDirName: z.string().trim().min(1).max(400),
    /** Probe lane; absent on receipts from before lanes existed, which mean `mlx-lm`. */
    lane: z.enum(QUALIFICATION_LANES).optional(),
    /** Upstream Hugging Face commit, only when every weight file's download metadata agrees. */
    upstream: z
      .object({
        repository: z.string().trim().min(1).max(400),
        commit: z.string().regex(/^[0-9a-f]{40}$/u),
      })
      .strict()
      .optional(),
    /** Ollama lane: the manifest and model layer this revision content-addresses. */
    ollama: z
      .object({
        name: z.string().trim().min(1).max(400),
        manifestPath: z.string().trim().min(1).max(1000),
        /** The digest the endpoint reported for the tag (may differ from the stored manifest's hash). */
        reportedDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional(),
        /** The single GGUF model layer, when the manifest has exactly one weight layer. */
        modelLayerDigest: z.string().regex(/^sha256:[0-9a-f]{64}$/u).optional(),
        /** Total bytes of every weight layer (one GGUF layer, or many tensor layers). */
        modelLayerBytes: z.number().int().positive(),
        weightLayerCount: z.number().int().positive().optional(),
        family: z.string().trim().min(1).max(100).optional(),
        parameterSize: z.string().trim().min(1).max(50).optional(),
        quantization: z.string().trim().min(1).max(50).optional(),
        format: z.string().trim().min(1).max(50).optional(),
        parentModel: z.string().trim().min(1).max(400).optional(),
        /** True when the model is thinking-capable and was probed with thinking off. */
        thinkingDisabled: z.boolean().optional(),
      })
      .strict()
      .optional(),
    status: z.enum(["qualified", "not-qualified", "not-run"]),
    reasons: z.array(reasonSchema).max(20),
    /** Content revision over the sorted weight files; absent when weights were never hashed. */
    revision: sha256RevisionSchema.optional(),
    /** Primary model-card source (identifier only; the runner never fetches it). */
    source: z
      .string()
      .max(2048)
      .url()
      .refine((value) => value.startsWith("https://"), "Use an https:// address")
      .optional(),
    weights: z
      .array(
        z
          .object({
            file: z.string().trim().min(1).max(200),
            bytes: z.number().int().positive(),
            sha256: z.string().regex(/^[0-9a-f]{64}$/u),
            /** Modification time when hashed; enables the size+mtime freshness fast path. */
            mtimeMs: z.number().nonnegative().optional(),
          })
          .strict(),
      )
      .max(64)
      .optional(),
    config: z
      .object({
        modelType: z.string().trim().min(1).max(100).optional(),
        architectures: z.array(z.string().trim().min(1).max(100)).max(8).optional(),
        contextWindow: z.number().int().positive().optional(),
      })
      .strict()
      .optional(),
    probes: z
      .object({
        load: loadProbeSchema,
        stream: streamProbeSchema,
        cancel: cancelProbeSchema,
        memory: memoryProbeSchema,
        /** Bounded single-function tool probe; not-run on receipts from before it existed. */
        tools: toolsProbeSchema,
        /** Bounded versioned quality suite; not-run on receipts from before it existed. */
        quality: qualityProbeSchema,
      })
      .strict(),
  })
  .strict();
export type QualificationCandidate = z.infer<typeof qualificationCandidateSchema>;

export const qualificationReceiptSchema = z
  .object({
    schemaVersion: z.literal(1),
    kind: z.literal("predictive-qualification"),
    runDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u, "Use a date such as 2026-10-19"),
    runner: z
      .object({
        name: z.string().trim().min(1).max(200),
        probeKind: z.literal(QUALIFICATION_PROBE_KIND),
        modelsRoot: z.string().trim().min(1).max(1000),
        sizeBoundBytes: z.number().int().positive(),
        probeTimeoutMs: z.number().int().positive(),
        streamMaxTokens: z.number().int().positive(),
        cancelMaxTokens: z.number().int().positive(),
        cancelAfterResponses: z.number().int().positive(),
        /** Lanes this run probed; absent means mlx-lm only. */
        lanes: z.array(z.enum(QUALIFICATION_LANES)).min(1).max(QUALIFICATION_LANES.length).optional(),
        /** True only when `modelsRoot` is the Orvlet Engine models folder of the run's data root. */
        engineModelsFolder: z.boolean().optional(),
        ollamaEndpoint: z.string().trim().min(1).max(500).optional(),
        ollamaModelsDir: z.string().trim().min(1).max(1000).optional(),
        toolProbeKind: z.literal(QUALIFICATION_TOOL_PROBE_KIND).optional(),
        qualitySuite: z.enum(QUALITY_PROBE_SUITE_IDS).optional(),
        /** Quality mode the run scored under (row 2367); absent on receipts from before it existed. */
        qualityMode: z.enum(["preserve", "as_quantized"]).optional(),
        label: z
          .string()
          .regex(/^[a-z0-9][a-z0-9-]{0,40}$/u)
          .optional(),
      })
      .strict(),
    environment: z
      .object({
        platform: z.string().trim().min(1).max(200),
        arch: z.string().trim().min(1).max(50),
        chip: z.string().trim().min(1).max(200).optional(),
        ramBytes: z.number().int().positive().optional(),
        nodeVersion: z.string().trim().min(1).max(50).optional(),
        pythonVersion: z.string().trim().min(1).max(50).optional(),
        mlxLmVersion: z.string().trim().min(1).max(50).optional(),
        ollamaVersion: z.string().trim().min(1).max(50).optional(),
      })
      .strict(),
    candidates: z.array(qualificationCandidateSchema).max(256),
    /** Derived by the pure gate from `candidates`; never hand-written. */
    registryEntries: z.array(capabilityRegistryEntrySchema).max(256),
    summary: z
      .object({
        considered: z.number().int().nonnegative(),
        qualified: z.number().int().nonnegative(),
        notQualified: z.number().int().nonnegative(),
        notRun: z.number().int().nonnegative(),
      })
      .strict(),
    /** `sha256:<hex>` over the canonical JSON of this receipt without this field. */
    contentHash: sha256RevisionSchema,
  })
  .strict()
  .refine(
    (receipt) =>
      receipt.candidates.every(
        (candidate) =>
          (candidate.probes.tools.status === "not-run" || receipt.runner.toolProbeKind !== undefined) &&
          (candidate.probes.quality.status === "not-run" || receipt.runner.qualitySuite !== undefined),
      ),
    "Tool or quality results require the receipt to name the tool probe kind and quality suite",
  );
export type QualificationReceipt = z.infer<typeof qualificationReceiptSchema>;
export type QualificationReceiptWithoutHash = Omit<QualificationReceipt, "contentHash">;

/** Deterministic JSON: sorted object keys, no whitespace. The hash input for receipts. */
export function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  const entries = Object.entries(value as Record<string, unknown>)
    .filter(([, item]) => item !== undefined)
    .sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return `{${entries
    .map(([key, item]) => `${JSON.stringify(key)}:${canonicalJson(item)}`)
    .join(",")}}`;
}

/** Canonical form of a receipt with the hash field removed, whichever shape it arrived in. */
export function canonicalQualificationReceiptJson(
  receipt: QualificationReceipt | QualificationReceiptWithoutHash,
): string {
  const { contentHash: _contentHash, ...withoutHash } = receipt as QualificationReceipt;
  return canonicalJson(withoutHash);
}

export interface QualificationVerdict {
  qualified: boolean;
  reasons: string[];
}

/**
 * The row-1594 gate. Qualified only on measured evidence: load, stream and cancel passed, the
 * stream produced enough tokens with positive speed measurements, a config context window and
 * a content revision exist. Tools/quality being not-run never blocks and is never upgraded.
 */
export function qualifyCandidate(candidate: QualificationCandidate): QualificationVerdict {
  const reasons: string[] = [];
  if (candidate.status === "not-run") reasons.push("candidate was not run");
  if (!candidate.revision) reasons.push("missing content revision");
  if (!candidate.source) reasons.push("missing primary source");
  if (!candidate.config?.contextWindow) reasons.push("missing config context window");
  const { load, stream, cancel } = candidate.probes;
  if (load.status !== "pass") reasons.push(`load probe ${load.status}`);
  if (stream.status !== "pass") reasons.push(`stream probe ${stream.status}`);
  if (cancel.status !== "pass") reasons.push(`cancel probe ${cancel.status}`);
  if (stream.status === "pass") {
    if ((stream.generationTokens ?? 0) < QUALIFICATION_MIN_STREAM_TOKENS)
      reasons.push(`stream produced fewer than ${QUALIFICATION_MIN_STREAM_TOKENS} tokens`);
    if (!stream.ttftMs) reasons.push("missing measured ttft");
    if (!stream.outputTokensPerSecond) reasons.push("missing measured output speed");
  }
  return { qualified: reasons.length === 0, reasons };
}

/** Context a derivation needs from the receipt itself (so re-derivation is reproducible). */
export interface QualificationDerivationContext {
  /** The receipt's `runner.engineModelsFolder`: whether mlx-lm checkpoints are engine-served. */
  engineModelsFolder?: boolean;
}

function catalogBindingsFor(
  candidate: QualificationCandidate,
  context: QualificationDerivationContext,
): CapabilityRegistryEntry["catalogBindings"] {
  if (candidate.lane === "ollama") {
    return [
      { providerFamily: OLLAMA_PROVIDER_FAMILY, modelId: candidate.localDirName },
      { providerFamily: ORVLET_ENGINE_PROVIDER_FAMILY, modelId: `ollama/${candidate.localDirName}` },
    ];
  }
  if (candidate.lane === "mlx-lm" && context.engineModelsFolder === true) {
    return [
      { providerFamily: ORVLET_ENGINE_PROVIDER_FAMILY, modelId: `orvlet/${candidate.localDirName}` },
    ];
  }
  return undefined;
}

function qualityFor(candidate: QualificationCandidate): CapabilityRegistryEntry["quality"] {
  const quality: NonNullable<CapabilityRegistryEntry["quality"]> = {};
  const probe = candidate.probes.quality;
  if (probe.status === "pass" && probe.byClass) {
    for (const taskClass of QUALITY_PROBE_CLASSES) {
      const result = probe.byClass[taskClass];
      if (result) quality[taskClass] = result.passed / result.total;
    }
  }
  const tools = candidate.probes.tools.status;
  if (tools === "pass") quality.tools = 1;
  else if (tools === "fail") quality.tools = 0;
  return Object.keys(quality).length > 0 ? quality : undefined;
}

/** The registry model ref a candidate is recorded under: `ollama` + `name:tag`, or `org` + `name`. */
export function qualificationCandidateModelRef(
  candidate: Pick<QualificationCandidate, "candidateId" | "lane" | "localDirName">,
): { providerId: string; modelId: string } | undefined {
  if (candidate.lane === "ollama") {
    return { providerId: OLLAMA_PROVIDER_FAMILY, modelId: candidate.localDirName };
  }
  const [providerId, ...rest] = candidate.candidateId.split("/");
  const modelId = rest.join("/");
  if (!providerId || !modelId) return undefined;
  return { providerId, modelId };
}

/**
 * The registry entry for one candidate, or undefined when the gate refuses it. The entry claims
 * exactly what was measured: local, text-only, tools only when the bounded tool probe passed,
 * quality only from the bounded suite (and the tool probe for `tools`), no price.
 */
export function registryEntryForQualifiedCandidate(
  candidate: QualificationCandidate,
  qualifiedAt: string,
  context: QualificationDerivationContext = {},
): CapabilityRegistryEntry | undefined {
  if (!qualifyCandidate(candidate).qualified) return undefined;
  const ref = qualificationCandidateModelRef(candidate);
  if (!ref) return undefined;
  const quality = qualityFor(candidate);
  const catalogBindings = catalogBindingsFor(candidate, context);
  return capabilityRegistryEntrySchema.parse({
    model: ref,
    revision: candidate.revision,
    source: candidate.source,
    qualifiedAt,
    location: "local",
    contextWindow: candidate.config?.contextWindow,
    modalities: ["text"],
    supportsTools: candidate.probes.tools.status === "pass",
    measured: {
      ttftMs: candidate.probes.stream.ttftMs,
      outputTokensPerSecond: candidate.probes.stream.outputTokensPerSecond,
    },
    ...(quality ? { quality } : {}),
    ...(catalogBindings ? { catalogBindings } : {}),
  });
}

/** Every registry entry a receipt's candidates honestly support, in candidate order. */
export function deriveRegistryEntries(
  candidates: readonly QualificationCandidate[],
  qualifiedAt: string,
  context: QualificationDerivationContext = {},
): CapabilityRegistryEntry[] {
  const entries: CapabilityRegistryEntry[] = [];
  for (const candidate of candidates) {
    const entry = registryEntryForQualifiedCandidate(candidate, qualifiedAt, context);
    if (entry) entries.push(entry);
  }
  return entries;
}

// ── Runtime loading support (row 1595) ──
// The pure halves of runtime receipt loading; the filesystem and hashing halves live in
// `qualification-receipt-node.ts`. The live router consumes only entries that pass every check
// there: schema, content hash, derivation match (below) and on-disk revision freshness.

/**
 * The exact string whose SHA-256 is a candidate's content revision: one `file:sha256` line per
 * weight file, in recorded order. The runner hashes this when it records a revision and the
 * runtime loader hashes it again over the bytes currently on disk, so both sides share one form.
 */
export function qualificationRevisionInput(
  weights: readonly { file: string; sha256: string }[],
): string {
  return weights.map((weight) => `${weight.file}:${weight.sha256}`).join("\n");
}

/** The derivation context a receipt records about itself. */
export function qualificationDerivationContext(
  receipt: Pick<QualificationReceipt, "runner">,
): QualificationDerivationContext {
  return receipt.runner.engineModelsFolder !== undefined
    ? { engineModelsFolder: receipt.runner.engineModelsFolder }
    : {};
}

/**
 * True only when a receipt's embedded registry entries are exactly what the gate derives from
 * its candidates (canonical-JSON equality). A receipt whose entries were edited — even with a
 * recomputed content hash — fails here, so no entry can be smuggled past the gate.
 */
export function qualificationReceiptEntriesMatch(receipt: QualificationReceipt): boolean {
  return (
    canonicalJson(receipt.registryEntries) ===
    canonicalJson(
      deriveRegistryEntries(receipt.candidates, receipt.runDate, qualificationDerivationContext(receipt)),
    )
  );
}

/**
 * The registry the live router sees: the user's inline `registry` from the setting first (an
 * explicit entry always wins for its model), then runtime-loaded receipt entries for models the
 * setting does not name, capped at the setting's own registry bound.
 */
export function mergePredictiveRegistryEntries(
  settingEntries: readonly CapabilityRegistryEntry[] | undefined,
  receiptEntries: readonly CapabilityRegistryEntry[],
): CapabilityRegistryEntry[] {
  const merged: CapabilityRegistryEntry[] = [];
  const seen = new Set<string>();
  for (const entry of [...(settingEntries ?? []), ...receiptEntries]) {
    if (merged.length >= PREDICTIVE_ROUTING_MAX_REGISTRY_ENTRIES) break;
    const key = adaptiveModelKey(entry.model);
    if (seen.has(key)) continue;
    seen.add(key);
    merged.push(entry);
  }
  return merged;
}

/**
 * A setting with runtime-loaded receipt entries merged in. Off (or absent) is returned
 * untouched — the caller must not even read receipts then — and so is an enabled setting when
 * no entry loaded, so the off/empty behavior stays exactly today's.
 */
export function withQualificationRegistryEntries(
  setting: PredictiveRoutingSetting | undefined,
  receiptEntries: readonly CapabilityRegistryEntry[],
): PredictiveRoutingSetting | undefined {
  if (!setting?.enabled || receiptEntries.length === 0) return setting;
  return { ...setting, registry: mergePredictiveRegistryEntries(setting.registry, receiptEntries) };
}
