// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { isPngBytes } from "@orvlet/shared";
import { z } from "zod";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  assertContainedExistingFile,
  assertContainedOutputPath,
  fileSha256,
  ImageWorkerError,
  runIsolatedPythonWorker,
} from "./pythonWorker.js";
import { ImageEditStepCache } from "./stepCache.js";

const logger = createServiceLogger("flux2-klein-edit");
const DEFAULT_WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "orvlet_flux2_klein_edit.py");

export const flux2KleinEditRequestSchema = z
  .object({
    pythonPath: z.string().min(2),
    modelDir: z.string().min(2),
    prompt: z.string().trim().min(1).max(4000),
    outputPath: z.string().min(2),
    allowedRoot: z.string().min(2).optional(),
    referenceImagePath: z.string().min(2).optional(),
    referenceImages: z.array(z.string().min(2)).max(8).optional(),
    maskPath: z.string().min(2).optional(),
    strength: z.number().gt(0).max(1).default(0.75),
    guidance: z.number().min(0).max(20).default(4),
    steps: z.number().int().min(1).max(200).default(4),
    seed: z.number().int().min(0).max(2_147_483_647).default(0),
    width: z.number().int().min(64).max(2048).refine((n) => n % 16 === 0, "width must be a multiple of 16").default(1024),
    height: z.number().int().min(64).max(2048).refine((n) => n % 16 === 0, "height must be a multiple of 16").default(1024),
    device: z.enum(["auto", "mps", "cuda", "cpu"]).default("auto"),
    revision: z.string().optional(),
  })
  .strict();

export type Flux2KleinEditRequest = z.input<typeof flux2KleinEditRequestSchema>;

export interface Flux2KleinEditResult {
  outputPath: string;
  modelClass: string;
  referenceCount: number;
  strength: number;
  guidance: number;
  steps: number;
  seed: number;
  width: number;
  height: number;
  cacheHit: boolean;
  resumedFromStep: number;
  sha256: string;
}

export interface Flux2KleinEditOptions {
  workerScriptPath?: string;
  stepCache?: ImageEditStepCache;
  stepCacheDir?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  onProgress?: (step: number, totalSteps: number) => void;
  signal?: AbortSignal;
}

function collectReferencePaths(input: z.infer<typeof flux2KleinEditRequestSchema>): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  if (input.referenceImagePath) {
    seen.add(input.referenceImagePath);
    out.push(input.referenceImagePath);
  }
  for (const item of input.referenceImages ?? []) {
    if (!seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

export class Flux2KleinEditService {
  private readonly workerScriptPath: string;
  private readonly stepCache: ImageEditStepCache | undefined;
  private readonly stepCacheDir: string | undefined;

  constructor(options: { workerScriptPath?: string; stepCache?: ImageEditStepCache; stepCacheDir?: string } = {}) {
    this.workerScriptPath = options.workerScriptPath ?? DEFAULT_WORKER_PATH;
    this.stepCache = options.stepCache;
    this.stepCacheDir = options.stepCacheDir;
  }

  async edit(rawRequest: Flux2KleinEditRequest, options: Flux2KleinEditOptions = {}): Promise<Flux2KleinEditResult> {
    const parsed = flux2KleinEditRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new ImageWorkerError("invalid-request", parsed.error.issues[0]?.message ?? "Invalid FLUX.2 Klein edit request.");
    }
    const req = parsed.data;
    const refPathsRaw = collectReferencePaths(req);
    const resolvedRefs = await Promise.all(
      refPathsRaw.map((p, idx) => assertContainedExistingFile(p, req.allowedRoot, `referenceImages[${idx}]`)),
    );
    const resolvedMask = req.maskPath ? await assertContainedExistingFile(req.maskPath, req.allowedRoot, "maskPath") : undefined;
    const resolvedOutput = await assertContainedOutputPath(req.outputPath, req.allowedRoot, "outputPath");

    const refHashes = await Promise.all(resolvedRefs.map((p) => fileSha256(p)));
    const maskHash = resolvedMask ? await fileSha256(resolvedMask) : undefined;
    const stepCache = options.stepCache ?? this.stepCache;
    const stepCacheDir = options.stepCacheDir ?? this.stepCacheDir;
    const cacheKey = ImageEditStepCache.computeKey({
      modelId: req.modelDir,
      ...(req.revision ? { revision: req.revision } : {}),
      prompt: req.prompt,
      seed: req.seed,
      width: req.width,
      height: req.height,
      steps: req.steps,
      guidance: req.guidance,
      strength: req.strength,
      stepIndex: Math.max(1, Math.floor(req.steps / 2)),
      ...(refHashes[0] ? { sourceImageSha256: refHashes[0] } : {}),
      referenceImageSha256s: refHashes,
      ...(maskHash ? { maskSha256: maskHash } : {}),
    });

    let tsCacheHit = false;
    if (stepCache) {
      const lookup = await stepCache.get(cacheKey);
      tsCacheHit = lookup.hit;
    }

    const args: string[] = [
      "--model-dir", req.modelDir,
      "--prompt", req.prompt,
      "--output", resolvedOutput,
      "--strength", String(req.strength),
      "--guidance", String(req.guidance),
      "--steps", String(req.steps),
      "--seed", String(req.seed),
      "--width", String(req.width),
      "--height", String(req.height),
      "--device", req.device,
      ...(req.allowedRoot ? ["--allowed-root", req.allowedRoot] : []),
      ...(resolvedMask ? ["--mask-path", resolvedMask] : []),
      ...resolvedRefs.flatMap((ref) => ["--reference-image", ref]),
      ...(stepCacheDir ? ["--step-cache-dir", stepCacheDir, "--step-cache-key", cacheKey] : []),
    ];

    logger.debug(undefined, "Starting FLUX.2 Klein edit", {
      steps: req.steps,
      refs: resolvedRefs.length,
      strength: req.strength,
      cacheKey,
    });

    const result = await runIsolatedPythonWorker({
      pythonPath: req.pythonPath,
      scriptPath: options.workerScriptPath ?? this.workerScriptPath,
      args,
      ...(options.env ? { env: options.env } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      onEvent: (event) => {
        if (event.event === "progress" && typeof event.step === "number" && typeof event.totalSteps === "number") {
          options.onProgress?.(event.step, event.totalSteps);
        }
      },
    });

    const errorEvent = [...result.events].reverse().find((e) => e.event === "error");
    if (result.code !== 0 || errorEvent) {
      const code = typeof errorEvent?.errorCode === "string" ? errorEvent.errorCode : "worker-failed";
      const message = typeof errorEvent?.message === "string"
        ? errorEvent.message
        : `FLUX.2 Klein edit worker failed with exit code ${String(result.code)}. ${result.stderr}`.trim();
      throw new ImageWorkerError(code, message);
    }

    const done = [...result.events].reverse().find((e) => e.event === "done");
    if (!done || done.ok !== true) {
      throw new ImageWorkerError("missing-done-event", "FLUX.2 Klein worker finished without a completion event.");
    }

    const outBytes = new Uint8Array(await readFile(resolvedOutput));
    if (!isPngBytes(outBytes)) {
      throw new ImageWorkerError("invalid-output-image", `Output is not a valid PNG: ${resolvedOutput}`);
    }

    if (stepCache && !tsCacheHit) {
      await stepCache.put(cacheKey, Math.max(1, Math.floor(req.steps / 2)), outBytes);
    }

    return {
      outputPath: resolvedOutput,
      modelClass: String(done.modelClass ?? "Flux2KleinPipeline"),
      referenceCount: Number(done.referenceCount ?? resolvedRefs.length),
      strength: Number(done.strength ?? req.strength),
      guidance: Number(done.guidance ?? req.guidance),
      steps: Number(done.steps ?? req.steps),
      seed: Number(done.seed ?? req.seed),
      width: Number(done.width ?? req.width),
      height: Number(done.height ?? req.height),
      cacheHit: Boolean(done.cacheHit) || tsCacheHit,
      resumedFromStep: Number(done.resumedFromStep ?? 0),
      sha256: String(done.sha256 ?? (await fileSha256(resolvedOutput))),
    };
  }
}
