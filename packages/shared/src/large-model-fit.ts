// The pre-download fit verdict for a large build (ledger row 2301;
// specs/large-models-model-library-rows-2300-2301.md): fully in memory, only with SSD expert paging,
// not at all, or unknown. Pure: callers pass the build's sizes and this Mac's memory and free disk.

import { MODEL_FIT_TIGHT_FRACTION } from "./local-model-fit.js";

const GIB = 1024 * 1024 * 1024;

/** Free space kept on the models volume besides the build's own files. */
export const LARGE_MODEL_DISK_HEADROOM_BYTES = 10 * GIB;

export type LargeModelFitVerdict = "in-memory" | "ssd-paging" | "cannot-run" | "unknown";

/** A measured decode rate with routed experts paged from SSD, and the Mac it was measured on. */
export interface MeasuredPagingSpeed {
  readonly tokensPerSecond: number;
  readonly machine: string;
  readonly note?: string;
}

export interface LargeModelFitInput {
  /** Every file the build downloads. */
  readonly totalBytes?: number;
  /** Memory needed while serving with every weight resident: weights, KV cache and runtime overhead. */
  readonly residentBytes?: number;
  /** The routed-expert part of the weights, when the build is a mixture of experts. */
  readonly routedExpertBytes?: number;
  /**
   * Memory needed with routed experts paged from SSD: dense weights, the expert store's working-set
   * floor, KV cache and overhead. Required for a paging verdict; never derived by subtraction.
   */
  readonly pagedResidentBytes?: number;
  /** The engine route that can page this build's routed experts; only Naive-N0.5 JANGH packs have one. */
  readonly expertPaging?: "jangh";
  /** This Mac's physical memory. */
  readonly totalMemoryBytes?: number;
  /** Free bytes on the volume that holds the models folder. */
  readonly freeDiskBytes?: number;
  /** A measured decode rate with paging, when one exists. */
  readonly measuredPaging?: MeasuredPagingSpeed;
  /** The total and resident sizes are reports, not read from files on this Mac. */
  readonly reported?: boolean;
  /** The resident estimate includes the KV cache; when false its shape was not known. */
  readonly residentIncludesKv?: boolean;
  /**
   * The caller cannot tell whether the build has a qualified paging route before its files are read
   * (a search result). Above memory it is then unknown, unless the free disk already rules it out.
   */
  readonly pagingRouteUnknown?: boolean;
}

export interface LargeModelFitEstimate {
  readonly verdict: LargeModelFitVerdict;
  readonly totalBytes?: number;
  readonly residentBytes?: number;
  readonly pagedResidentBytes?: number;
  /** The download's requirement: the build plus the disk headroom. */
  readonly diskNeedBytes?: number;
  readonly freeDiskBytes?: number;
  /** The resident requirement as a share of physical memory (0–1+). */
  readonly share?: number;
  readonly reported?: boolean;
  /** The measured paging speed as one sentence, when one exists. */
  readonly speed?: string;
  /** One plain-English sentence for the headline. */
  readonly explanation: string;
  /** The facts behind the verdict, one sentence each. */
  readonly reasons: readonly string[];
}

function positive(value: number | undefined): number | undefined {
  return value !== undefined && Number.isFinite(value) && value > 0 ? value : undefined;
}

function gib(bytes: number): string {
  return `${(bytes / GIB).toFixed(bytes >= 10 * GIB ? 0 : 1)} GB`;
}

/**
 * The pre-download verdict for a large build (row 2301). It answers whether the build fits this Mac
 * fully in memory, only with SSD expert paging, or not at all, from the total size, the resident
 * size, the routed-expert part, this Mac's memory and free disk. Missing evidence is `unknown`; a
 * paging verdict is only given for a JANGH pack with a reported paged resident size.
 */
export function estimateLargeModelFit(input: LargeModelFitInput): LargeModelFitEstimate {
  const total = positive(input.totalBytes);
  const memory = positive(input.totalMemoryBytes);
  if (!total) {
    return {
      verdict: "unknown",
      explanation: "The build does not report its total size, so its fit for this Mac is unknown.",
      reasons: [],
    };
  }
  if (!memory) {
    return {
      totalBytes: total,
      verdict: "unknown",
      explanation: "This Mac's memory could not be read, so the build's fit is unknown.",
      reasons: [],
    };
  }
  const resident = Math.max(positive(input.residentBytes) ?? total, total);
  const routedExperts = Math.min(positive(input.routedExpertBytes) ?? 0, total);
  const pagedResident = positive(input.pagedResidentBytes);
  const diskNeed = total + LARGE_MODEL_DISK_HEADROOM_BYTES;
  const freeDisk = positive(input.freeDiskBytes);
  const diskFits = freeDisk === undefined ? undefined : freeDisk >= diskNeed;
  const share = resident / memory;
  const comfortable = share <= MODEL_FIT_TIGHT_FRACTION;
  const paging = input.expertPaging === "jangh" && routedExperts > 0 ? pagedResident : undefined;
  const reasons: string[] = [];
  const reportedNote = input.reported
    ? " The sizes are reported by its publisher or the owner's watch, not read from files on this Mac."
    : "";
  const kvNote =
    input.residentIncludesKv === false ? " The KV cache is not included because the model's shape is not known." : "";

  if (resident <= memory) {
    if (diskFits === false) {
      reasons.push(
        `The download needs about ${gib(diskNeed)} on disk (the build plus ${gib(LARGE_MODEL_DISK_HEADROOM_BYTES)} of headroom), and ${gib(freeDisk!)} is free.`,
      );
      return {
        totalBytes: total,
        residentBytes: resident,
        diskNeedBytes: diskNeed,
        freeDiskBytes: freeDisk!,
        share,
        ...(input.reported ? { reported: true } : {}),
        verdict: "cannot-run",
        explanation: `It fits in memory, but the download cannot fit this Mac's free disk.${reportedNote}`,
        reasons,
      };
    }
    const left = memory - resident;
    const systemNote = comfortable
      ? ` It leaves about ${gib(left)} for macOS and other apps.`
      : ` That leaves only about ${gib(left)} for macOS and other apps, so it may swap under load.`;
    const diskNote =
      diskFits === undefined
        ? ` Free disk could not be read; the download needs about ${gib(diskNeed)}.`
        : ` The download needs about ${gib(diskNeed)} on disk.`;
    return {
      totalBytes: total,
      residentBytes: resident,
      diskNeedBytes: diskNeed,
      ...(freeDisk !== undefined ? { freeDiskBytes: freeDisk } : {}),
      share,
      ...(input.reported ? { reported: true } : {}),
      verdict: "in-memory",
      explanation: `Fits fully in memory: about ${gib(resident)} while loaded, ${Math.round(share * 100)}% of this Mac's ${gib(memory)}.${kvNote}${systemNote}${diskNote}${reportedNote}`,
      reasons,
    };
  }

  if (routedExperts > 0 || input.expertPaging === "jangh") {
    if (!paging) {
      reasons.push(
        routedExperts > 0
          ? `Its routed experts are about ${gib(routedExperts)}; Orvlet's SSD expert paging is qualified only for Naive-N0.5 JANGH packs, and its paged resident size is not reported for this build.`
          : "Orvlet's SSD expert paging is qualified only for Naive-N0.5 JANGH packs, and this build does not report a paged resident size.",
      );
    } else if (paging > memory) {
      reasons.push(
        `Even with SSD expert paging, about ${gib(paging)} stays in memory (dense weights, the expert working-set floor, KV cache and overhead), more than this Mac's ${gib(memory)}.`,
      );
    } else if (diskFits === false) {
      reasons.push(
        `With SSD expert paging it needs about ${gib(paging)} in memory, which fits, but the download needs about ${gib(diskNeed)} on disk and ${gib(freeDisk!)} is free.`,
      );
      return {
        totalBytes: total,
        residentBytes: resident,
        pagedResidentBytes: paging,
        diskNeedBytes: diskNeed,
        freeDiskBytes: freeDisk!,
        share,
        ...(input.reported ? { reported: true } : {}),
        verdict: "cannot-run",
        explanation: `It could run only with SSD expert paging, but the download cannot fit this Mac's free disk.${reportedNote}`,
        reasons,
      };
    } else if (diskFits === undefined) {
      reasons.push(
        `With SSD expert paging about ${gib(paging)} stays in memory, but free disk could not be read; the download needs about ${gib(diskNeed)}.`,
      );
      return {
        totalBytes: total,
        residentBytes: resident,
        pagedResidentBytes: paging,
        diskNeedBytes: diskNeed,
        share,
        ...(input.reported ? { reported: true } : {}),
        verdict: "unknown",
        explanation: "It would need SSD expert paging, but this Mac's free disk could not be read.",
        reasons,
      };
    } else {
      const speed = input.measuredPaging
        ? `About ${input.measuredPaging.tokensPerSecond} tokens/s measured with SSD paging on ${input.measuredPaging.machine}${input.measuredPaging.note ? ` (${input.measuredPaging.note})` : ""}.`
        : "Speed with SSD paging is not established for this build.";
      return {
        totalBytes: total,
        residentBytes: resident,
        pagedResidentBytes: paging,
        diskNeedBytes: diskNeed,
        freeDiskBytes: freeDisk!,
        share,
        ...(input.reported ? { reported: true } : {}),
        ...(input.measuredPaging ? { speed } : {}),
        verdict: "ssd-paging",
        explanation: `Runs only with SSD expert paging: about ${gib(paging)} stays in memory (${Math.round((paging / memory) * 100)}% of this Mac's ${gib(memory)}) and ${gib(routedExperts)} of routed experts page from the SSD. The download needs about ${gib(diskNeed)} on disk and ${gib(freeDisk!)} is free.${kvNote}${reportedNote}`,
        reasons: [speed],
      };
    }
  } else if (input.pagingRouteUnknown) {
    if (freeDisk !== undefined && diskFits === false) {
      reasons.push(
        `It does not fit fully in memory, and the download needs about ${gib(diskNeed)} on disk (the build plus ${gib(LARGE_MODEL_DISK_HEADROOM_BYTES)} of headroom) while ${gib(freeDisk)} is free, so no load path can run it here.`,
      );
      return {
        totalBytes: total,
        residentBytes: resident,
        diskNeedBytes: diskNeed,
        freeDiskBytes: freeDisk,
        share,
        ...(input.reported ? { reported: true } : {}),
        verdict: "cannot-run",
        explanation: `Cannot run on this Mac: it does not fit fully in memory (about ${gib(resident)}, ${Math.round(share * 100)}% of this Mac's ${gib(memory)}), and the download cannot fit the free disk.${kvNote}${reportedNote}`,
        reasons,
      };
    }
    reasons.push(
      "It does not fit fully in memory. Whether its routed experts can page from SSD is not established before its files are read, so Orvlet does not promise a paging load here.",
    );
    return {
      totalBytes: total,
      residentBytes: resident,
      diskNeedBytes: diskNeed,
      ...(freeDisk !== undefined ? { freeDiskBytes: freeDisk } : {}),
      share,
      ...(input.reported ? { reported: true } : {}),
      verdict: "unknown",
      explanation: `Fit unknown: it does not fit fully in memory (about ${gib(resident)}, ${Math.round(share * 100)}% of this Mac's ${gib(memory)}), and a paging route is not established before download.${kvNote}${reportedNote}`,
      reasons,
    };
  } else {
    reasons.push(`All weights resident need about ${gib(resident)}, more than this Mac's ${gib(memory)}.`);
  }

  if (freeDisk !== undefined && diskFits === false) {
    reasons.push(
      `The download needs about ${gib(diskNeed)} on disk (the build plus ${gib(LARGE_MODEL_DISK_HEADROOM_BYTES)} of headroom), and ${gib(freeDisk)} is free.`,
    );
  }
  return {
    totalBytes: total,
    residentBytes: resident,
    ...(paging !== undefined ? { pagedResidentBytes: paging } : {}),
    diskNeedBytes: diskNeed,
    ...(freeDisk !== undefined ? { freeDiskBytes: freeDisk } : {}),
    share,
    ...(input.reported ? { reported: true } : {}),
    verdict: "cannot-run",
    explanation: `Cannot run on this Mac: about ${gib(resident)} while loaded, ${Math.round(share * 100)}% of this Mac's ${gib(memory)}${routedExperts > 0 ? `, and ${gib(routedExperts)} of routed experts cannot page here` : ""}.${kvNote}${reportedNote}`,
    reasons,
  };
}
