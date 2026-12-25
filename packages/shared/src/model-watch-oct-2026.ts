// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Models from the owner's October 2026 open-model watch that the Model library recognises (ledger rows 2714, 2715,
// 2716; specs/model-watch-oct-2026.md). Pure facts read from each Hugging Face repository on 2026-10-31: licence,
// task and file sizes. Nothing here reads the machine or the network, and recognising a model does not mean the
// Orvlet Engine can run it: `engineSupport` says so on the card.

import type { OrvletEngineLicense } from "./orvlet-engine.js";
import { ORVLET_ENGINE_OVERHEAD_BYTES } from "./local-model-fit.js";
import { estimateLargeModelFit, type LargeModelFitEstimate } from "./large-model-fit.js";

const SOURCE = "Hugging Face repository file listing read 2026-10-31 (sum of file sizes); not read from files on this Mac.";

export const MIT_LICENSE: OrvletEngineLicense = {
  id: "mit",
  name: "MIT",
  link: "https://opensource.org/license/mit",
  category: "permissive",
  requiresAcceptance: false,
  summary: "The MIT licence permits use, change and redistribution with the copyright notice.",
};

export const APACHE_LICENSE: OrvletEngineLicense = {
  id: "apache-2.0",
  name: "Apache-2.0",
  link: "https://www.apache.org/licenses/LICENSE-2.0",
  category: "permissive",
  requiresAcceptance: false,
  summary: "Apache-2.0 permits use, change and redistribution with its notices and a patent grant.",
};

/** The MiniMax H3 Community License Agreement as published with the weights (not an OSI licence). */
export const MINIMAX_H3_LICENSE: OrvletEngineLicense = {
  id: "minimax-h3-community-license-agreement",
  name: "MiniMax H3 Community License",
  link: "https://huggingface.co/MiniMaxAI/MiniMax-H3/blob/main/LICENSE",
  category: "restrictive",
  requiresAcceptance: true,
  summary:
    "Not an open-source licence and not simply non-commercial: the grant is limited to the Applicable Territory, which excludes the European Union, the United Kingdom, South Korea and the United States; products earning over 20 million US dollars a year need MiniMax's written authorization; commercial products must display \"MiniMax H3\"; an acceptable-use policy applies. Read the full text before use.",
};

export type WatchModelKind = "text" | "vision-text" | "ocr-vlm" | "image-to-3d" | "video-base" | "video-adapter" | "speech";

export interface WatchModel {
  readonly id: string;
  readonly repository: string;
  readonly name: string;
  readonly vendor: string;
  readonly kind: WatchModelKind;
  readonly task: string;
  readonly license: OrvletEngineLicense;
  readonly totalBytes: number;
  readonly sizeSource: string;
  /** For an adapter: the `id` of the base model it needs present. */
  readonly baseModelId?: string;
  /** What the Orvlet Engine can do with this model today; honest about missing architectures. */
  readonly engineSupport: string;
  readonly summary: string;
  /**
   * The Create route the bundled engine offers once the weights are in the models folder (specs/model-watch-oct-2026.md,
   * "Native routes"): `command` is the engine subcommand that runs one media tool job on the model folder.
   */
  readonly engineRoute?: WatchModelEngineRoute;
}

export interface WatchModelEngineRoute {
  readonly command: "ocr";
  readonly modality: "document";
  readonly label: string;
  readonly timeoutMinutes: number;
}

export const WATCH_MODELS: readonly WatchModel[] = [
  {
    // Row 2515: LFM3's text model, listed so the catalog names it before the engine can load it. Sizes are the
    // GGUF repository's Q6_K file plus the projector-free MLX 4-bit folder, read 2026-11-02.
    id: "lfm3-1-7b",
    repository: "LiquidAI/LFM3-1.7B-GGUF",
    name: "LFM3-1.7B",
    vendor: "Liquid AI",
    kind: "text",
    task: "Text generation (Q4 QAT, Q6 and Q8 GGUF; 4-bit and 8-bit MLX)",
    license: {
      id: "lfm1.0",
      name: "LFM Open License 1.0",
      link: "https://huggingface.co/LiquidAI/LFM3-1.7B/blob/main/LICENSE",
      category: "restrictive",
      requiresAcceptance: true,
      summary: "Liquid AI's own licence for the LFM weights: free use below a yearly revenue threshold and separate terms above it. Read the full text before use.",
    },
    totalBytes: 1_427_638_304,
    sizeSource: "Hugging Face repository file listing read 2026-11-02 (LFM3-1.7B-Q6_K.gguf); not read from files on this Mac.",
    engineSupport:
      "Loads in the Orvlet Engine from the Q4 QAT, Q6_K and Q8_0 GGUF files through the pinned llama.cpp lfm3 architecture; greedy replies match llama-server (row 2515 receipt).",
    summary: "Liquid AI's 1.7B edge text model, published as GGUF (QAD-Q4_0, Q4_K_M, Q6_K, Q8_0) and as MLX 4-bit and 8-bit folders.",
  },
  {
    // Row 2515: LFM3's vision model, listed with its GGUF quantization and MLX 8-bit folder (2026-11-02).
    id: "lfm3-vl-2b",
    repository: "LiquidAI/LFM3-VL-2B-GGUF",
    name: "LFM3-VL-2B (image input)",
    vendor: "Liquid AI",
    kind: "vision-text",
    task: "Image and text to text (Q4 QAT, Q6 and Q8 GGUF; 8-bit MLX)",
    license: {
      id: "lfm1.0",
      name: "LFM Open License 1.0",
      link: "https://huggingface.co/LiquidAI/LFM3-VL-2B/blob/main/LICENSE",
      category: "restrictive",
      requiresAcceptance: true,
      summary: "Liquid AI's own licence for the LFM weights: free use below a yearly revenue threshold and separate terms above it. Read the full text before use.",
    },
    totalBytes: 1_500_000_000,
    sizeSource: "Hugging Face repository file listing read 2026-11-02 (GGUF quantizations and the MLX 8-bit folder); not read from files on this Mac.",
    engineSupport:
      "The Q4 QAT, Q6_K and Q8_0 GGUF files load and answer text prompts in the Orvlet Engine, and with the published Q8_0 projector file the engine answers image questions greedily from every quant (orvlet-engine vision-ask; row 2515 receipt).",
    summary: "Liquid AI's 2B vision-language edge model, the sibling of LFM3-1.7B, published as GGUF and as an MLX 8-bit folder.",
  },
  {
    id: "unlimited-ocr-2",
    repository: "baidu/Unlimited-OCR-2",
    name: "Unlimited-OCR-2",
    vendor: "Baidu",
    kind: "ocr-vlm",
    task: "Document OCR (image + text to text)",
    license: MIT_LICENSE,
    totalBytes: 6_874_852_786,
    sizeSource: SOURCE,
    engineSupport:
      "Runs on the native engine (no Python). With the published weights in the models folder, Settings > Media > Create > Document to Markdown offers this model and turns a page image into Markdown with its tables.",
    summary: "A vision-language model for scanned pages and tables, published with custom model code.",
    engineRoute: { command: "ocr", modality: "document", label: "Document parser: Unlimited-OCR-2 (native engine)", timeoutMinutes: 30 },
  },
  {
    id: "minimax-h3",
    repository: "MiniMaxAI/MiniMax-H3",
    name: "MiniMax-H3",
    vendor: "MiniMax",
    kind: "video-base",
    task: "Text/image/audio to synchronised video and audio",
    license: MINIMAX_H3_LICENSE,
    totalBytes: 498_474_749_480,
    sizeSource: SOURCE,
    engineSupport: "Recognised only: no engine route runs video generation. It is the base model its adapters below require.",
    summary: "The video-generation base model that the Pika-H3-Flex and Open-H3-Regenerate-2K adapters are trained on.",
  },
  {
    id: "pika-h3-flex",
    repository: "Pika-Labs/Pika-H3-Flex",
    name: "Pika-H3-Flex",
    vendor: "Pika Labs",
    kind: "video-adapter",
    task: "Image-to-video with audio (LoRA on MiniMax-H3)",
    license: MINIMAX_H3_LICENSE,
    totalBytes: 219_913_842_680,
    sizeSource: SOURCE,
    baseModelId: "minimax-h3",
    engineSupport: "Recognised only: an adapter needs its base model present before anything may run.",
    summary: "A MiniMax-H3 adapter for image-to-video with synchronised audio.",
  },
  {
    id: "open-h3-regenerate-2k",
    repository: "Efficient-Large-Model/Open-H3-Regenerate-2K",
    name: "Open-H3-Regenerate-2K",
    vendor: "Efficient-Large-Model",
    kind: "video-adapter",
    task: "Video refinement to 2K (LoRA on MiniMax-H3)",
    license: MINIMAX_H3_LICENSE,
    totalBytes: 164_904_315_541,
    sizeSource: SOURCE,
    baseModelId: "minimax-h3",
    engineSupport: "Recognised only: an adapter needs its base model present before anything may run.",
    summary: "A MiniMax-H3 adapter that refines generated video to 2K.",
  },
  {
    id: "maya2-native",
    repository: "maya-research/maya2-native",
    name: "maya2-native",
    vendor: "Maya Research",
    kind: "speech",
    task: "Multilingual streaming text-to-speech with voice cloning (as, bn, en, gu, hi, kn, ml, mr, or, pa, ta, te)",
    license: APACHE_LICENSE,
    totalBytes: 5_056_357_559,
    sizeSource: SOURCE,
    engineSupport: "Named voices speak through an MLX port of the model (specs/maya2-native-mlx.md); cloning from a reference recording is not ported.",
    summary: "Indic-language speech with streaming output and voice cloning from a reference clip.",
  },
  {
    id: "idol",
    repository: "speridlabs/idol",
    name: "idol",
    vendor: "Sperid Labs",
    kind: "image-to-3d",
    task: "Single image to 3D Gaussian splat",
    license: APACHE_LICENSE,
    totalBytes: 3_128_391_338,
    sizeSource: SOURCE,
    engineSupport: "Set up a local model3d route with the idol Python SDK, DINOv3 and the FLUX.2 Klein VAE. Then choose Media → Create to convert a photo.",
    summary: "Turns one photo into a 3D Gaussian-splat file.",
  },
];

export function watchModel(id: string): WatchModel | undefined {
  return WATCH_MODELS.find((model) => model.id === id);
}

export type AdapterRunDecision = { ok: true } | { ok: false; reason: string };

/** An adapter may run only when its base model is present (`installedIds` are watch-model ids found in the models folder). */
export function adapterRunDecision(model: WatchModel, installedIds: ReadonlySet<string>): AdapterRunDecision {
  if (model.baseModelId === undefined) return { ok: true };
  if (installedIds.has(model.baseModelId)) return { ok: true };
  const base = watchModel(model.baseModelId);
  return { ok: false, reason: `${model.name} is an adapter and needs its base model ${base?.name ?? model.baseModelId} (${base?.repository ?? "unknown"}) in the models folder first.` };
}

export function watchModelFit(model: WatchModel, facts: { readonly totalMemoryBytes?: number; readonly freeDiskBytes?: number }): LargeModelFitEstimate {
  return estimateLargeModelFit({
    totalBytes: model.totalBytes,
    residentBytes: model.totalBytes + ORVLET_ENGINE_OVERHEAD_BYTES,
    totalMemoryBytes: facts.totalMemoryBytes,
    freeDiskBytes: facts.freeDiskBytes,
    reported: true,
    residentIncludesKv: false,
  });
}

/** The folder or model with this repository's name in the models folder (ids look like `owner--name` or `name`), if any. */
export function watchModelEntry<Entry extends { readonly id: string; readonly name?: string | null }>(model: WatchModel, installed: readonly Entry[]): Entry | undefined {
  const tail = (model.repository.split("/")[1] ?? model.repository).toLowerCase();
  const joined = model.repository.replace("/", "--").toLowerCase();
  return installed.find((entry) => {
    const id = entry.id.toLowerCase();
    return id.includes(joined) || id.endsWith(tail) || id.includes(`/${tail}`) || (entry.name ?? "").toLowerCase() === tail;
  });
}

/** Whether a folder or model with this repository's name is in the models folder. */
export function watchModelInstalled(model: WatchModel, installed: readonly { readonly id: string; readonly name?: string | null }[]): boolean {
  return watchModelEntry(model, installed) !== undefined;
}

export function watchModelRouteId(model: WatchModel): string {
  return `watch-${model.id}`;
}
