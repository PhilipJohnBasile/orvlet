// The model recommended on a fresh Mac (specs/ui-redesign.md, row P1-2). Pure: it reads only this Mac's memory and free disk
// (passed in) and a small catalog of ready-to-run builds, and uses the same run plan as the model library (row 2760).
// Sizes are the published file sizes rounded up; a speed is never invented. Unknown KV is not "no room".
import { planModelRun, RUN_PLAN_TURN_MARGIN_BYTES, type PlanMac } from "./model-run-plan.js";

const GB = 1000 ** 3;

export interface FirstModelEntry {
  readonly repositoryId: string;
  readonly name: string;
  /** Published size of the 4-bit build, rounded up. */
  readonly totalBytes: number;
  readonly note: string;
  /** Publisher of the base model; the files come from the conversion repository (`repositoryId`). */
  readonly publisher: string;
  /** The base model the conversion repository names (`base_model` in its model card). */
  readonly baseModel: string;
  /**
   * Licence identifier from the model cards of the conversion and base repositories (they agree), read on
   * `FIRST_MODEL_CATALOG_LICENSE_READ_AT`. A fallback only: once the engine resolves the licence (the download
   * record's `license`), the card shows the engine's value, and the engine's licence gate is unchanged.
   */
  readonly license: string;
}

/** The date the catalog's `license`, `publisher` and `baseModel` values were read from the Hugging Face model cards. */
export const FIRST_MODEL_CATALOG_LICENSE_READ_AT = "2026-12-12";

/** Smallest to largest. */
export const FIRST_MODEL_CATALOG: readonly FirstModelEntry[] = [
  {
    repositoryId: "mlx-community/Qwen3-0.6B-4bit",
    name: "Qwen3 0.6B",
    totalBytes: Math.ceil(0.4 * GB),
    note: "Tiny and fast; good for simple questions.",
    publisher: "Qwen",
    baseModel: "Qwen/Qwen3-0.6B",
    license: "Apache-2.0",
  },
  {
    repositoryId: "mlx-community/Qwen3-4B-4bit",
    name: "Qwen3 4B",
    totalBytes: Math.ceil(2.4 * GB),
    note: "A good everyday balance.",
    publisher: "Qwen",
    baseModel: "Qwen/Qwen3-4B",
    license: "Apache-2.0",
  },
  {
    repositoryId: "mlx-community/Qwen3-8B-4bit",
    name: "Qwen3 8B",
    totalBytes: Math.ceil(4.7 * GB),
    note: "Stronger answers and code.",
    publisher: "Qwen",
    baseModel: "Qwen/Qwen3-8B",
    license: "Apache-2.0",
  },
  {
    repositoryId: "mlx-community/Qwen3-14B-4bit",
    name: "Qwen3 14B",
    totalBytes: Math.ceil(8.5 * GB),
    note: "The best answers a laptop can run comfortably.",
    publisher: "Qwen",
    baseModel: "Qwen/Qwen3-14B",
    license: "Apache-2.0",
  },
];

/** The model may use at most this share of memory so the Mac stays pleasant to use. */
export const FIRST_MODEL_MEMORY_SHARE = 0.4;

export interface FirstModelRecommendation {
  readonly kind: "local" | "cloud";
  readonly entry?: FirstModelEntry;
  readonly alternatives: readonly FirstModelEntry[];
  /** One sentence for the card. */
  readonly sentence: string;
  /** A number only when this exact build was measured on this exact Mac; otherwise the honest "not measured" line. */
  readonly speedSentence: string;
}

/** A measured decode speed for one first-run build on one Mac. Never extrapolated to another build or machine. */
export interface FirstModelSpeedMeasurement {
  readonly repositoryId: string;
  readonly quantization: string;
  readonly tokensPerSecond: number;
  readonly machine: string;
  readonly memoryBytes: number;
  readonly measuredAt: string;
  readonly limits: string;
}

/**
 * Recorded on an Apple M5 Max with 128 GB of memory from the row 1719 performance matrix (Orvlet Engine, 2026-10-30): a 4,096-token
 * prompt, 128 greedy output tokens, thinking off. A Mac with a different chip or memory size does not use it, and no other build borrows it.
 */
export const FIRST_MODEL_SPEED_MEASUREMENTS: readonly FirstModelSpeedMeasurement[] = [
  {
    repositoryId: "mlx-community/Qwen3-8B-4bit",
    quantization: "4-bit",
    tokensPerSecond: 88.5,
    machine: "Apple M5 Max",
    memoryBytes: 137438953472,
    measuredAt: "2026-10-30",
    limits: "4,096-token prompt, 128 greedy output tokens, thinking off (row 1719 performance matrix).",
  },
];

/** The run plan reserves 8 GiB for the system, which would rule out every 8 GB Mac; the share rule below already keeps headroom, so the budget is 75 percent of memory. */
function planMac(mac: PlanMac): PlanMac {
  const memory = mac.totalMemoryBytes ?? 0;
  return { ...mac, budgetBytes: mac.budgetBytes ?? Math.floor(memory * 0.75) };
}

function fits(entry: FirstModelEntry, mac: PlanMac, checkDisk: boolean): boolean {
  const memory = mac.totalMemoryBytes ?? 0;
  if (memory <= 0 || entry.totalBytes > memory * FIRST_MODEL_MEMORY_SHARE) return false;
  const planned = planMac(mac);
  const budget = planned.budgetBytes ?? 0;
  // Published size plus the run plan's runtime allowance is the known floor. These builds have no KV geometry, and the plan does not guess one.
  if (entry.totalBytes + RUN_PLAN_TURN_MARGIN_BYTES > budget) return false;
  const plan = planModelRun(
    { repositoryId: entry.repositoryId, mixtureOfExperts: false, variants: [{ name: "mlx-4bit", format: "mlx", quantization: "4bit", totalBytes: entry.totalBytes }] },
    checkDisk ? planned : { ...planned, freeDiskBytes: Number.MAX_SAFE_INTEGER },
  );
  // "unknown" means the cache was not read. "cannot-run" is a disk refusal or a plan that does not fit.
  return plan.residency === "resident" || plan.residency === "unknown";
}

function sizeText(bytes: number): string {
  return `${(bytes / GB).toFixed(1)} GB`;
}

export interface FirstModelMac extends PlanMac {
  /** The chip's own name, from the local memory read; a measurement only applies to the same chip and memory. */
  readonly machineName?: string;
}

export function recommendFirstModel(mac: FirstModelMac, measurements: readonly FirstModelSpeedMeasurement[] = FIRST_MODEL_SPEED_MEASUREMENTS): FirstModelRecommendation {
  const usable = FIRST_MODEL_CATALOG.filter((entry) => fits(entry, mac, true));
  const measured = (entry: FirstModelEntry) => measurements.find((item) =>
    item.repositoryId.toLowerCase() === entry.repositoryId.toLowerCase() && item.machine === mac.machineName && item.memoryBytes === mac.totalMemoryBytes);
  const speedSentence = "Speed is not measured on this Mac yet.";
  if (usable.length === 0) {
    const fitsWithMoreDisk = FIRST_MODEL_CATALOG.some((entry) => fits(entry, mac, false));
    return {
      kind: "cloud",
      alternatives: [],
      sentence: !mac.totalMemoryBytes
        ? "Orvlet could not read this Mac's memory. You can pick a model size yourself or use a cloud model."
        : fitsWithMoreDisk
          ? "There is not enough free disk space to download a model. Free some space, or use a cloud model with your own key."
          : "This Mac does not have room to run a useful model comfortably. You can use a cloud model with your own key instead.",
      speedSentence,
    };
  }
  // Prefer the largest build whose speed was measured on this exact Mac; otherwise the largest build that fits.
  const entry = [...usable].reverse().find((candidate) => measured(candidate)) ?? usable[usable.length - 1]!;
  const speed = measured(entry);
  return {
    kind: "local",
    entry,
    alternatives: [...usable].reverse().filter((candidate) => candidate !== entry),
    sentence: `Recommended for this Mac: ${entry.name}, ${sizeText(entry.totalBytes)}. ${entry.note}`,
    speedSentence: speed ? `Measured at ${speed.tokensPerSecond.toFixed(1)} tok/s on ${speed.machine} for this build.` : speedSentence,
  };
}
