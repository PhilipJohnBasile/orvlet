// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Recognised large builds in the Model library (ledger rows 2300 and 2301;
// specs/large-models-model-library-rows-2300-2301.md). Pure facts: which repository the owner's open
// model watch names, its licence, and the published or reported sizes. Nothing here reads the machine
// or the network, and no entry is offered for download: Orvlet has no qualified route for these
// builds, so the card is the licence notice and the fits-this-Mac verdict.

import type { OrvletEngineLicense } from "./orvlet-engine.js";
import { ORVLET_ENGINE_OVERHEAD_BYTES } from "./local-model-fit.js";
import { estimateLargeModelFit, type LargeModelFitEstimate } from "./large-model-fit.js";

const GIB = 1024 * 1024 * 1024;

/** Meta's open-weight Muse Spark repository (the 816B/42B MoE; the 3-bit build is a community pack). */
export const MUSE_SPARK_OPEN_REPOSITORY = "meta-models/Muse-Spark-Open-816B-A42B";
/** The 3-bit MLX build's size as the owner's watch reports it (~344 GiB); not a file listing here. */
export const MUSE_SPARK_OPEN_3BIT_BYTES = 344 * GIB;

/** Muse Model License: open weights under Meta's terms, not an OSI licence, gated on Hugging Face. */
export const MUSE_MODEL_LICENSE: OrvletEngineLicense = {
  id: "muse-model-license",
  name: "Muse Model License",
  link: `https://huggingface.co/${MUSE_SPARK_OPEN_REPOSITORY}`,
  category: "restrictive",
  requiresAcceptance: true,
  summary:
    "Open weights under Meta's Muse Model License: not an OSI licence, gated on Hugging Face, and its terms apply to use and redistribution.",
};

/** A measured or reported decode rate, with the machine and conditions it belongs to. */
export interface LargeModelSpeed {
  readonly tokensPerSecond: number;
  readonly machine: string;
  readonly note: string;
}

/** One build the library recognises, with the facts its licence and fit verdict need. */
export interface RecognisedLargeModel {
  /** Stable id for the card and its tests. */
  readonly id: string;
  readonly repository: string;
  readonly name: string;
  readonly vendor: string;
  readonly totalParameters: number;
  readonly activeParameters: number;
  readonly format: string;
  readonly quantization: string;
  /** Every byte the build's files occupy, as reported (see `sizeReported`). */
  readonly totalBytes: number;
  /** Bytes of routed experts within `totalBytes`, when the build is a mixture of experts. */
  readonly routedExpertBytes?: number;
  /** Memory with routed experts paged from SSD; only with a qualified JANGH pack. */
  readonly pagedResidentBytes?: number;
  /** The engine route that can page this build's routed experts; only Naive-N0.5 JANGH packs have one. */
  readonly expertPaging?: "jangh";
  readonly license: OrvletEngineLicense;
  /** The sizes are the publisher's or the owner's report, not a file listing on this Mac. */
  readonly sizeReported: true;
  readonly sizeSource: string;
  /** A rate reported for a fully resident load elsewhere, when the watch records one. */
  readonly reportedSpeed?: LargeModelSpeed;
  /** A rate measured with expert paging, when one exists. */
  readonly measuredPagingSpeed?: LargeModelSpeed;
  readonly summary: string;
}

/**
 * The recognised builds. Today this is the Muse Spark Open entry: the watched build whose licence and
 * size are documented. A build without a verified licence or size is not listed.
 */
export const RECOGNISED_LARGE_MODELS: readonly RecognisedLargeModel[] = [
  {
    id: "muse-spark-open",
    repository: MUSE_SPARK_OPEN_REPOSITORY,
    name: "Muse Spark Open",
    vendor: "Meta",
    totalParameters: 816_000_000_000,
    activeParameters: 42_000_000_000,
    format: "MLX",
    quantization: "3-bit",
    totalBytes: MUSE_SPARK_OPEN_3BIT_BYTES,
    license: MUSE_MODEL_LICENSE,
    sizeReported: true,
    sizeSource:
      "Publisher or community report, 2026-10-26; not a file listing on this Mac.",
    reportedSpeed: {
      tokensPerSecond: 21,
      machine: "M3 Ultra, 512 GB",
      note: "reported fully resident on a much larger Mac; not measured on this Mac and not a paging rate",
    },
    summary:
      "Meta's open-weight mixture-of-experts model: 816B parameters in total, 42B active per token, multimodal, with a Muse Model License that is not an OSI licence.",
  },
];

/** The recognised build with this id, when the library lists it. */
export function recognisedLargeModel(id: string): RecognisedLargeModel | undefined {
  return RECOGNISED_LARGE_MODELS.find((entry) => entry.id === id);
}

/**
 * The pre-download verdict for a recognised build. The resident figure is its files plus the
 * Orvlet Engine's overhead; the reported size does not include a KV cache estimate because the
 * build's shape is not read here (row 2301).
 */
export function recognisedLargeModelFit(
  entry: RecognisedLargeModel,
  facts: { readonly totalMemoryBytes?: number; readonly freeDiskBytes?: number },
): LargeModelFitEstimate {
  return estimateLargeModelFit({
    totalBytes: entry.totalBytes,
    residentBytes: entry.totalBytes + ORVLET_ENGINE_OVERHEAD_BYTES,
    ...(entry.routedExpertBytes !== undefined ? { routedExpertBytes: entry.routedExpertBytes } : {}),
    ...(entry.pagedResidentBytes !== undefined
      ? { pagedResidentBytes: entry.pagedResidentBytes + ORVLET_ENGINE_OVERHEAD_BYTES }
      : {}),
    ...(entry.expertPaging !== undefined ? { expertPaging: entry.expertPaging } : {}),
    ...(entry.measuredPagingSpeed !== undefined ? { measuredPaging: entry.measuredPagingSpeed } : {}),
    totalMemoryBytes: facts.totalMemoryBytes,
    freeDiskBytes: facts.freeDiskBytes,
    reported: entry.sizeReported,
    residentIncludesKv: false,
  });
}
