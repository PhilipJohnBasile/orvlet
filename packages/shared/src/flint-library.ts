// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Recursive Flint in the Model library (ledger rows 2039 and 2131; specs/flint-model-library.md).
// Pure facts and rules: which Hugging Face build Orvlet offers, the one revision it may download,
// and whether this Mac can run it. Nothing here reads the machine or the network.

const GIB = 1024 * 1024 * 1024;

/** The Apple Silicon 4-bit MLX build of Recursive Flint (Apache-2.0). */
export const FLINT_REPOSITORY = "RecursiveSI/flint-int4";
/**
 * The one commit Orvlet downloads (committed 2026-10-21). The download names this revision and the
 * engine fails the request when the Hub cannot serve exactly it; it never falls back to `main`.
 */
export const FLINT_PINNED_REVISION = "3b93f9053b530488405ae9fca51d4900d6ce21f0";
/** Bytes the download fetches for the pinned revision (the runtime files the engine selects). */
export const FLINT_DOWNLOAD_BYTES = 22_579_862_154;
/** Unified memory below which rec's `rec doctor` refuses Flint, and so does Orvlet. */
export const FLINT_MIN_UNIFIED_MEMORY_BYTES = 48 * GIB;
/** Free disk rec documents for Flint (the weights plus working space). */
export const FLINT_RECOMMENDED_FREE_DISK_BYTES = 30 * GIB;
export const FLINT_CARD_URL = "https://huggingface.co/RecursiveSI/flint-int4";

export interface FlintMachineFacts {
  /** Physical (unified) memory in bytes, when the local Host reported it. */
  readonly memoryTotalBytes?: number | undefined;
  readonly platform?: string | undefined;
  readonly architecture?: string | undefined;
  /** The processor name the local Host reports, for example "Apple M3 Max". */
  readonly chipName?: string | undefined;
}

export interface FlintGateReason {
  readonly check: "platform" | "memory";
  readonly message: string;
}

export interface FlintGate {
  /** `available` when every known fact passes, `unavailable` when one fails, `unknown` when none could be read. */
  readonly state: "available" | "unavailable" | "unknown";
  readonly reasons: readonly FlintGateReason[];
  /** Set when Flint runs here but not at the speed rec documents (row 2188); never a refusal. */
  readonly notice?: string;
}

/** Chips rec documents Flint for; any other Apple Silicon chip with enough memory loads through the native non-resident path. */
const FAST_FLINT_CHIPS = /\bM(?:4 Pro|5 Pro|5 Max|[6-9]\d*)\b/u;

/** `fast` for the chips rec supports, `reduced` for other Apple chips (M2/M3/M4 Max and so on), `unknown` without a name. */
export function flintSpeedClass(chipName: string | undefined): "fast" | "reduced" | "unknown" {
  if (!chipName || !/\bApple\b/u.test(chipName)) return "unknown";
  return FAST_FLINT_CHIPS.test(chipName) ? "fast" : "reduced";
}

function gibLabel(bytes: number): string {
  const gib = bytes / GIB;
  return `${Number.isInteger(gib) ? gib : gib.toFixed(1)} GB`;
}

/**
 * The hardware gate. Like `rec doctor`, it explains why Flint is unavailable: Flint needs an Apple
 * Silicon Mac with at least 48 GB of unified memory. A fact the Host did not report is unknown, not a
 * pass; the download itself still checks free disk space before it starts.
 */
export function evaluateFlintGate(facts: FlintMachineFacts): FlintGate {
  const reasons: FlintGateReason[] = [];
  let known = 0;
  if (facts.platform !== undefined || facts.architecture !== undefined) {
    known += 1;
    if (facts.platform !== undefined && facts.platform !== "darwin") {
      reasons.push({ check: "platform", message: `Flint runs on Apple Silicon Macs only; this computer reports ${facts.platform}.` });
    } else if (facts.architecture !== undefined && facts.architecture !== "arm64") {
      reasons.push({ check: "platform", message: `Flint needs an Apple Silicon Mac; this Mac reports ${facts.architecture}.` });
    }
  }
  const memory = facts.memoryTotalBytes;
  if (memory !== undefined && Number.isFinite(memory) && memory > 0) {
    known += 1;
    // Mac memory is sold in round sizes; allow the small gap between marketed and reported bytes.
    if (memory < FLINT_MIN_UNIFIED_MEMORY_BYTES - 0.5 * GIB) {
      reasons.push({
        check: "memory",
        message:
          `Flint needs at least ${gibLabel(FLINT_MIN_UNIFIED_MEMORY_BYTES)} of unified memory: its 4-bit weights are ` +
          `${gibLabel(FLINT_DOWNLOAD_BYTES)} and the model needs room for its context cache. This Mac has ${gibLabel(memory)}.`,
      });
    }
  }
  if (reasons.length > 0) return { state: "unavailable", reasons };
  const reduced = flintSpeedClass(facts.chipName) === "reduced";
  return {
    state: known === 0 ? "unknown" : "available",
    reasons,
    ...(reduced
      ? {
          notice: `Flint will load on ${facts.chipName} through the native non-resident decode path. It runs slower here than on the M4 Pro, M5 Pro and M5 Max that rec documents; speed is not guaranteed.`,
        }
      : {}),
  };
}

export interface FlintDownloadRequest {
  readonly source: "huggingface";
  readonly repository: typeof FLINT_REPOSITORY;
  readonly format: "mlx";
  readonly revision: typeof FLINT_PINNED_REVISION;
}

/** The only download request the Flint entry sends. */
export function flintDownloadRequest(): FlintDownloadRequest {
  return { source: "huggingface", repository: FLINT_REPOSITORY, format: "mlx", revision: FLINT_PINNED_REVISION };
}

/** True when a recorded download is Flint at exactly the pinned revision. */
export function isPinnedFlintRevision(download: { readonly repository: string; readonly revision: string }): boolean {
  return download.repository === FLINT_REPOSITORY && download.revision === FLINT_PINNED_REVISION;
}
