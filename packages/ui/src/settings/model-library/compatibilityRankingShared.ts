/**
 * Model library → Browse → Compatibility ranking (specs/model-library-multi-hub.md, "Compatibility
 * ranking"): ranks entries from the sources the user selected (models on this Mac and the current
 * explicit search) by task, format, memory, hardware and runtime evidence. Pure: no I/O, no
 * fetch, no vendor list. Missing evidence is `unknown`, never `compatible`.
 */
import {
  estimateModelFit,
  formatMemoryGiB,
  modelSizeTier,
  type ModelFitEstimate,
  type ModelFitInput,
  type OrvletEngineLicense,
  type OrvletEngineModel,
  type OrvletEngineSearchResult,
  type OrvletEngineSupervisorState,
} from "@orvlet/shared";
import {
  estimateRowText,
  formatLabel,
  libraryFitInput,
  libraryHasRepository,
  searchFitInput,
  sourceLabel,
  type EstimateContext,
} from "./modelLibraryShared.js";
import {
  check,
  localTaskCheck,
  searchTaskCheck,
  type CompatibilityCheck,
  type CompatibilityCheckId,
  type CompatibilityTask,
  type CompatibilityVerdict,
} from "./compatibilityTaskEvidence.js";

export type { CompatibilityCheck, CompatibilityCheckId, CompatibilityTask, CompatibilityVerdict };

export type CompatibilityFormat = "any" | "mlx" | "gguf";

export const COMPATIBILITY_CHECKS: readonly CompatibilityCheckId[] = ["task", "format", "memory", "hardware", "runtime"];

export const COMPATIBILITY_CHECK_LABELS: Readonly<Record<CompatibilityCheckId, string>> = {
  task: "Task",
  format: "Format",
  memory: "Memory",
  hardware: "Hardware",
  runtime: "Runtime",
};

export const COMPATIBILITY_VERDICT_LABELS: Readonly<Record<CompatibilityVerdict, string>> = {
  compatible: "Compatible",
  incompatible: "Incompatible",
  unknown: "Unknown",
};

export const COMPATIBILITY_TASKS: ReadonlyArray<{ readonly value: CompatibilityTask; readonly label: string }> = [
  { value: "text-generation", label: "Text generation" },
  { value: "image-text-to-text", label: "Image and text" },
  { value: "feature-extraction", label: "Embeddings" },
];

export const COMPATIBILITY_FORMATS: ReadonlyArray<{ readonly value: CompatibilityFormat; readonly label: string }> = [
  { value: "any", label: "Any format" },
  { value: "mlx", label: "MLX" },
  { value: "gguf", label: "GGUF" },
];

/** What the local Host reports about this Mac (`getLocalMachineMemory`); absent fields are unknown. */
export interface MachineHardwareFacts {
  readonly platform?: string;
  readonly architecture?: string;
  /** The processor name, for the Flint speed notice (row 2188). */
  readonly chipName?: string;
}

export interface CompatibilityRankingRequest {
  readonly task: CompatibilityTask;
  readonly format: CompatibilityFormat;
  readonly context: EstimateContext;
  readonly totalMemoryBytes: number | undefined;
  readonly hardware: MachineHardwareFacts | undefined;
  /** The Model library's latest refreshed Engine state (availability and memory budget). */
  readonly engine: Pick<OrvletEngineSupervisorState, "process" | "detail" | "status"> | undefined;
}

export interface CompatibilitySources {
  /** Models on this Mac, when the user selected that source. */
  readonly local?: readonly OrvletEngineModel[];
  /** The current explicit search's results, when the user selected that source. */
  readonly search?: readonly OrvletEngineSearchResult[];
  /** The whole Library, used only to say a search result is already on this Mac. */
  readonly library?: readonly OrvletEngineModel[];
}

interface RankedEntryBase {
  readonly key: string;
  readonly id: string;
  readonly format: string;
  readonly sourceLabel: string;
  readonly license: OrvletEngineLicense | null | undefined;
  readonly verdict: CompatibilityVerdict;
  readonly checks: readonly CompatibilityCheck[];
  /** How many of the five checks are compatible. */
  readonly passed: number;
  /** The shared estimate, shown in the Memory reason (it may rely on assumed parts). */
  readonly fit: ModelFitEstimate;
  /** What the memory evidence establishes; only this orders entries, never an assumed estimate. */
  readonly memory: MemoryEvidence;
}

/**
 * The memory fit established by evidence. An estimate without an assumed part counts in full; one
 * that relies on an assumed part (weights from a parameter count, a KV cache from typical models)
 * counts only through its reported part (reported weights plus the Engine's overhead), which can
 * show it is too large but never that it fits.
 */
export interface MemoryEvidence {
  readonly level: ModelFitEstimate["level"];
  /** Bytes the evidence establishes: the whole estimate when `complete`, otherwise a lower bound. */
  readonly bytes: number | undefined;
  readonly complete: boolean;
}

export type RankedCompatibilityEntry =
  | (RankedEntryBase & { readonly origin: "local"; readonly model: OrvletEngineModel })
  | (RankedEntryBase & {
      readonly origin: "search";
      readonly result: OrvletEngineSearchResult;
      readonly onThisMac: boolean;
    });

function formatCheck(format: string, requested: CompatibilityFormat, origin: "local" | "search"): CompatibilityCheck {
  const normalized = format.trim().toLowerCase();
  const label = formatLabel(normalized);
  if (requested !== "any" && normalized !== requested) {
    return check("format", "incompatible", `${label}, not the selected ${formatLabel(requested)}.`);
  }
  if (normalized === "mlx" || normalized === "gguf") {
    return check("format", "compatible", `${label}, a format the Orvlet Engine serves.`);
  }
  if (normalized === "safetensors" && origin === "local") {
    return check("format", "compatible", "Unquantized safetensors weights, which the Orvlet Engine reads with MLX.");
  }
  if (normalized === "diffusers") {
    return check("format", "incompatible", "A Diffusers pipeline, which the Orvlet Engine uses only for image generation.");
  }
  return check("format", "unknown", `Orvlet does not recognize the ${label || "unnamed"} format.`);
}

/** What the estimate establishes once its assumed parts are set aside (see MemoryEvidence). */
function memoryEvidence(estimate: ModelFitEstimate, input: ModelFitInput): MemoryEvidence {
  if (estimate.level === "unknown" || estimate.requiredBytes === undefined) {
    return { level: "unknown", bytes: undefined, complete: false };
  }
  if (!estimate.assumed) return { level: estimate.level, bytes: estimate.requiredBytes, complete: true };
  if (input.weightsAssumed || estimate.weightsBytes === undefined) return { level: "unknown", bytes: undefined, complete: false };
  const reported = estimateModelFit({
    weightsBytes: estimate.weightsBytes,
    overheadBytes: estimate.overheadBytes,
    totalMemoryBytes: input.totalMemoryBytes,
  });
  return { level: reported.level === "too-large" ? "too-large" : "unknown", bytes: reported.requiredBytes, complete: false };
}

function memoryCheck(estimate: ModelFitEstimate, input: ModelFitInput, evidence: MemoryEvidence): CompatibilityCheck {
  const detail = (estimateRowText(estimate, input) ?? estimate.explanation).replace(/\.$/u, "");
  if (estimate.level !== "unknown" && estimate.assumed) {
    if (evidence.level === "too-large" && evidence.bytes !== undefined) {
      const share = positive(input.totalMemoryBytes) ? ` (${Math.round((evidence.bytes / input.totalMemoryBytes!) * 100)}% of ${formatMemoryGiB(input.totalMemoryBytes!)})` : "";
      return check(
        "memory",
        "incompatible",
        `Too large from its reported weights and the Orvlet Engine's overhead alone, about ${formatMemoryGiB(evidence.bytes)}${share}, before any KV cache.`,
      );
    }
    return check(
      "memory",
      "unknown",
      `Not established: the estimate relies on assumed sizes (${detail}). Details reads the source's file sizes and model shape.`,
    );
  }
  switch (estimate.level) {
    case "fits":
      return check("memory", "compatible", `Fits: ${detail}.`);
    case "tight":
      return check("memory", "compatible", `Tight fit, little memory left for other apps: ${detail}.`);
    case "too-large":
      return check("memory", "incompatible", `Too large: ${detail}.`);
    default:
      return check("memory", "unknown", estimate.explanation);
  }
}

function positive(value: number | null | undefined): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** The running Engine's admission budget (physical memory less headroom, at most Metal's working set or a lower configured wired limit). */
function engineBudgetBytes(engine: CompatibilityRankingRequest["engine"]): number | undefined {
  return engine?.process === "running" ? positive(engine.status?.memory.budgetBytes) : undefined;
}

function hardwareCheck(
  memory: MemoryEvidence,
  hardware: MachineHardwareFacts | undefined,
  engine: CompatibilityRankingRequest["engine"],
): CompatibilityCheck {
  const platform = hardware?.platform?.trim();
  const architecture = hardware?.architecture?.trim();
  if (!platform || !architecture) {
    return check("hardware", "unknown", "This Mac's operating system and processor were not reported, so hardware support is unknown.");
  }
  if (platform !== "darwin" || architecture !== "arm64") {
    return check(
      "hardware",
      "incompatible",
      `The Orvlet Engine runs MLX and GGUF models on Apple silicon Macs; this computer reports ${platform} on ${architecture}.`,
    );
  }
  const budget = engineBudgetBytes(engine);
  const required = memory.bytes;
  if (budget !== undefined && required !== undefined && !memory.complete) {
    // Only the reported part (weights plus overhead) is evidence: it can exceed the budget, but it
    // never shows the whole model inside it.
    return required > budget
      ? check(
          "hardware",
          "incompatible",
          `Apple silicon (arm64), but its reported weights and overhead alone, about ${formatMemoryGiB(required)}, exceed the Orvlet Engine's ${formatMemoryGiB(budget)} memory budget on this Mac.`,
        )
      : check(
          "hardware",
          "compatible",
          `Apple silicon (arm64): the Orvlet Engine runs MLX and GGUF models on Metal. Its memory estimate relies on assumed sizes, so it is not compared with the Engine's ${formatMemoryGiB(budget)} memory budget.`,
        );
  }
  if (budget !== undefined && required !== undefined) {
    return required <= budget
      ? check("hardware", "compatible", `Apple silicon (arm64); about ${formatMemoryGiB(required)} is within the Orvlet Engine's ${formatMemoryGiB(budget)} memory budget on this Mac.`)
      : check(
          "hardware",
          "incompatible",
          `Apple silicon (arm64), but about ${formatMemoryGiB(required)} exceeds the Orvlet Engine's ${formatMemoryGiB(budget)} memory budget on this Mac (its admission limit: physical memory less headroom, at most Metal's working set or a lower configured limit).`,
        );
  }
  return check("hardware", "compatible", "Apple silicon (arm64): the Orvlet Engine runs MLX and GGUF models on Metal.");
}

function engineUnavailable(engine: CompatibilityRankingRequest["engine"]): CompatibilityCheck | undefined {
  return engine?.process === "unavailable"
    ? check("runtime", "incompatible", engine.detail?.trim() || "The Orvlet Engine is not included in this build.")
    : undefined;
}

function localRuntimeCheck(model: OrvletEngineModel, engine: CompatibilityRankingRequest["engine"]): CompatibilityCheck {
  const unavailable = engineUnavailable(engine);
  if (unavailable) return unavailable;
  const readiness = model.readiness.trim();
  if (model.kind === "unsupported") {
    return check("runtime", "incompatible", readiness || "The Orvlet Engine cannot load this model.");
  }
  if (model.kind === "embedding") {
    // The Engine lists every sentence-encoder candidate as `embedding`, including candidates whose
    // validation it rejected, and verifies an encoder's files only when it loads it.
    return check(
      "runtime",
      "unknown",
      `Not established until the Orvlet Engine loads it: the Engine lists sentence encoders before validating them. Its assessment: ${readiness || "none reported."}`,
    );
  }
  return check(
    "runtime",
    "compatible",
    readiness ? `The Orvlet Engine assessed its files: ${readiness}` : "The Orvlet Engine assessed its files as loadable.",
  );
}

function searchRuntimeCheck(engine: CompatibilityRankingRequest["engine"]): CompatibilityCheck {
  return (
    engineUnavailable(engine) ??
    check(
      "runtime",
      "unknown",
      "Not assessed yet: the Orvlet Engine decides architecture support from the files once they are on this Mac.",
    )
  );
}

function verdictOf(checks: readonly CompatibilityCheck[]): CompatibilityVerdict {
  if (checks.some((item) => item.verdict === "incompatible")) return "incompatible";
  return checks.every((item) => item.verdict === "compatible") ? "compatible" : "unknown";
}

function finish(checks: CompatibilityCheck[]): { checks: CompatibilityCheck[]; verdict: CompatibilityVerdict; passed: number } {
  return { checks, verdict: verdictOf(checks), passed: checks.filter((item) => item.verdict === "compatible").length };
}

function hubLabel(result: OrvletEngineSearchResult): string {
  return result.source === "modelscope" ? "ModelScope" : "Hugging Face";
}

function rankLocal(model: OrvletEngineModel, request: CompatibilityRankingRequest): RankedCompatibilityEntry {
  const input: ModelFitInput = {
    ...libraryFitInput(model, request.totalMemoryBytes, request.context),
    requireKvCacheEstimate: true,
  };
  const fit = estimateModelFit(input);
  const memory = memoryEvidence(fit, input);
  return {
    origin: "local",
    model,
    key: `local:${model.id}`,
    id: model.id,
    format: model.format,
    sourceLabel: `On this Mac · ${sourceLabel(model.source)}`,
    license: model.license,
    fit,
    memory,
    ...finish([
      localTaskCheck(model, request.task),
      formatCheck(model.format, request.format, "local"),
      memoryCheck(fit, input, memory),
      hardwareCheck(memory, request.hardware, request.engine),
      localRuntimeCheck(model, request.engine),
    ]),
  };
}

const SEARCH_FORMAT_WORD: Readonly<Record<"mlx" | "gguf", RegExp>> = {
  mlx: /(^|[^a-z0-9])mlx([^a-z0-9]|$)/u,
  gguf: /(^|[^a-z0-9])gguf([^a-z0-9]|$)/u,
};

/**
 * The format a search result is known to have. Hugging Face searches send the selected format as a
 * filter, so its results carry it. ModelScope's search takes no format filter: there the format
 * is known only when the result's id or tags name exactly one of MLX or GGUF.
 */
export function searchResultFormat(result: OrvletEngineSearchResult): string | null {
  if ((result.source ?? "huggingface") !== "modelscope") return result.format;
  const words = [result.id, ...result.tags].map((value) => value.toLowerCase());
  const named = (["mlx", "gguf"] as const).filter((format) => words.some((word) => SEARCH_FORMAT_WORD[format].test(word)));
  return named.length === 1 ? (named[0] ?? null) : null;
}

const UNKNOWN_SEARCH_FORMAT = "Format unknown";

function searchFormatCheck(result: OrvletEngineSearchResult, known: string | null, requested: CompatibilityFormat): CompatibilityCheck {
  if (known === null) {
    return check(
      "format",
      "unknown",
      "ModelScope does not filter its search by format, and this result's id and tags do not name MLX or GGUF.",
    );
  }
  const verdict = formatCheck(known, requested, "search");
  if ((result.source ?? "huggingface") !== "modelscope" || verdict.verdict === "incompatible") return verdict;
  return check(verdict.id, verdict.verdict, `${verdict.reason} Named by this result's id or tags; ModelScope does not filter its search by format.`);
}

function rankSearch(
  result: OrvletEngineSearchResult,
  request: CompatibilityRankingRequest,
  library: readonly OrvletEngineModel[],
): RankedCompatibilityEntry {
  const source = result.source ?? "huggingface";
  const input = searchFitInput(result, request.totalMemoryBytes, request.context);
  const fit = estimateModelFit(input);
  const memory = memoryEvidence(fit, input);
  const knownFormat = searchResultFormat(result);
  return {
    origin: "search",
    result,
    onThisMac: libraryHasRepository(library, result.id, source),
    key: `${source}:${result.format}:${result.id}`,
    id: result.id,
    format: knownFormat ?? UNKNOWN_SEARCH_FORMAT,
    sourceLabel: `${hubLabel(result)} search`,
    license: result.license,
    fit,
    memory,
    ...finish([
      searchTaskCheck(result, request.task),
      searchFormatCheck(result, knownFormat, request.format),
      memoryCheck(fit, input, memory),
      hardwareCheck(memory, request.hardware, request.engine),
      searchRuntimeCheck(request.engine),
    ]),
  };
}

const VERDICT_ORDER: Readonly<Record<CompatibilityVerdict, number>> = { compatible: 0, unknown: 1, incompatible: 2 };
const FIT_ORDER: Readonly<Record<ModelFitEstimate["level"], number>> = { fits: 0, tight: 1, unknown: 2, "too-large": 3 };

/** Only a complete estimate (no assumed part) places an entry in a memory tier. */
function sizeTier(entry: RankedCompatibilityEntry): number {
  return entry.memory.complete && entry.memory.bytes !== undefined ? modelSizeTier(entry.memory.bytes) : -1;
}

/**
 * Ranks the selected sources: verdict, then compatible checks, then the evidence-based memory fit,
 * then the larger memory tier, then models on this Mac before search results, then downloads, then id.
 */
export function rankModelCompatibility(
  sources: CompatibilitySources,
  request: CompatibilityRankingRequest,
): RankedCompatibilityEntry[] {
  const library = sources.library ?? sources.local ?? [];
  const entries = [
    ...(sources.local ?? []).map((model) => rankLocal(model, request)),
    ...(sources.search ?? []).map((result) => rankSearch(result, request, library)),
  ];
  return entries.sort(
    (a, b) =>
      VERDICT_ORDER[a.verdict] - VERDICT_ORDER[b.verdict] ||
      b.passed - a.passed ||
      FIT_ORDER[a.memory.level] - FIT_ORDER[b.memory.level] ||
      sizeTier(b) - sizeTier(a) ||
      (a.origin === "local" ? 0 : 1) - (b.origin === "local" ? 0 : 1) ||
      (b.origin === "search" ? b.result.downloads : 0) - (a.origin === "search" ? a.result.downloads : 0) ||
      a.id.localeCompare(b.id),
  );
}

/** One line naming the hardware evidence the ranking used, with what is missing. */
export function describeHardwareEvidence(
  hardware: MachineHardwareFacts | undefined,
  totalMemoryBytes: number | undefined,
  engine: CompatibilityRankingRequest["engine"],
): string {
  const platform = hardware?.platform?.trim();
  const architecture = hardware?.architecture?.trim();
  const processor =
    platform && architecture
      ? platform === "darwin" && architecture === "arm64"
        ? "macOS on Apple silicon (arm64)"
        : `${platform} on ${architecture}`
      : "operating system and processor not reported";
  const memory = positive(totalMemoryBytes) ? `${formatMemoryGiB(totalMemoryBytes!)} of memory` : "memory not read";
  const budget = engineBudgetBytes(engine);
  const engineText =
    engine?.process === "unavailable"
      ? "Orvlet Engine not included in this build"
      : budget !== undefined
        ? `Orvlet Engine memory budget ${formatMemoryGiB(budget)}`
        : "Orvlet Engine memory budget shown once the Engine is running";
  return `This Mac: ${processor}, ${memory}, ${engineText}.`;
}
