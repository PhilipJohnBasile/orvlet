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

const logger = createServiceLogger("auto-object-mask");
const DEFAULT_MASK_WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "orvlet_auto_mask_worker.py");

export const autoObjectMaskRequestSchema = z
  .object({
    pythonPath: z.string().min(2),
    inputImagePath: z.string().min(2),
    outputMaskPath: z.string().min(2),
    allowedRoot: z.string().min(2).optional(),
    detectorModelDir: z.string().min(2).optional(),
    label: z.string().trim().min(1).max(120).optional(),
    mode: z.enum(["auto", "detector", "saliency"]).default("auto"),
    threshold: z.number().min(0.05).max(0.95).default(0.5),
  })
  .strict();

export type AutoObjectMaskRequest = z.input<typeof autoObjectMaskRequestSchema>;

export interface MaskBoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface AutoObjectMaskResult {
  maskPath: string;
  width: number;
  height: number;
  boundingBox: MaskBoundingBox;
  foregroundRatio: number;
  method: "rfdetr-local" | "open-vocab-local" | "deterministic-saliency-fallback";
  sha256: string;
  label?: string;
  confidence?: number;
  fallbackReason?: string;
}

const maskDoneSchema = z.object({
  event: z.literal("done"),
  ok: z.literal(true),
  maskPath: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  boundingBox: z.object({
    x: z.number().int().nonnegative(),
    y: z.number().int().nonnegative(),
    width: z.number().int().nonnegative(),
    height: z.number().int().nonnegative(),
  }),
  foregroundRatio: z.number().min(0).max(1),
  method: z.enum(["rfdetr-local", "open-vocab-local", "deterministic-saliency-fallback"]),
  sha256: z.string(),
  label: z.string().optional(),
  confidence: z.number().optional(),
  fallbackReason: z.string().optional(),
});

export class AutoObjectMaskService {
  private readonly workerScriptPath: string;

  constructor(options: { workerScriptPath?: string } = {}) {
    this.workerScriptPath = options.workerScriptPath ?? DEFAULT_MASK_WORKER_PATH;
  }

  async generateMask(
    rawRequest: AutoObjectMaskRequest,
    options: { env?: NodeJS.ProcessEnv; timeoutMs?: number; signal?: AbortSignal } = {},
  ): Promise<AutoObjectMaskResult> {
    const parsed = autoObjectMaskRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new ImageWorkerError("invalid-request", parsed.error.issues[0]?.message ?? "Invalid auto-mask request.");
    }
    const req = parsed.data;
    const resolvedInput = await assertContainedExistingFile(req.inputImagePath, req.allowedRoot, "inputImagePath");
    const resolvedOutput = await assertContainedOutputPath(req.outputMaskPath, req.allowedRoot, "outputMaskPath");

    const args: string[] = [
      "--input-image", resolvedInput,
      "--output-mask", resolvedOutput,
      "--mode", req.mode,
      "--threshold", String(req.threshold),
      ...(req.allowedRoot ? ["--allowed-root", req.allowedRoot] : []),
      ...(req.detectorModelDir ? ["--detector-model-dir", req.detectorModelDir] : []),
      ...(req.label ? ["--label", req.label] : []),
    ];

    logger.debug(undefined, "Generating automatic object mask", { mode: req.mode, label: req.label });

    const run = await runIsolatedPythonWorker({
      pythonPath: req.pythonPath,
      scriptPath: this.workerScriptPath,
      args,
      ...(options.env ? { env: options.env } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    });

    const err = [...run.events].reverse().find((e) => e.event === "error");
    if (run.code !== 0 || err) {
      const code = typeof err?.errorCode === "string" ? err.errorCode : "mask-worker-failed";
      const message = typeof err?.message === "string"
        ? err.message
        : `Auto-mask worker failed with exit code ${String(run.code)}. ${run.stderr}`.trim();
      throw new ImageWorkerError(code, message);
    }

    const doneRaw = [...run.events].reverse().find((e) => e.event === "done");
    const doneParsed = maskDoneSchema.safeParse(doneRaw);
    if (!doneParsed.success) {
      throw new ImageWorkerError("invalid-mask-result", "Auto-mask worker returned invalid completion metadata.");
    }

    const bytes = new Uint8Array(await readFile(resolvedOutput));
    if (!isPngBytes(bytes)) {
      throw new ImageWorkerError("invalid-mask-png", `Generated mask is not a valid PNG: ${resolvedOutput}`);
    }

    const data = doneParsed.data;
    return {
      maskPath: resolvedOutput,
      width: data.width,
      height: data.height,
      boundingBox: data.boundingBox,
      foregroundRatio: data.foregroundRatio,
      method: data.method,
      sha256: await fileSha256(resolvedOutput),
      ...(data.label ? { label: data.label } : {}),
      ...(data.confidence !== undefined ? { confidence: data.confidence } : {}),
      ...(data.fallbackReason ? { fallbackReason: data.fallbackReason } : {}),
    };
  }
}
