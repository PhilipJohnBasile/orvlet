// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  assertContainedExistingFile,
  assertContainedOutputPath,
  fileSha256,
  ImageWorkerError,
  runIsolatedPythonWorker,
} from "../image/pythonWorker.js";
import { verifyGaussianOutput, type SplatBounds } from "./splatFormat.js";

const logger = createServiceLogger("idol-splat-service");
const DEFAULT_IDOL_WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "orvlet_idol_splat_worker.py");

export const idolSplatRequestSchema = z
  .object({
    pythonPath: z.string().min(2),
    modelDir: z.string().min(2),
    inputImagePath: z.string().min(2),
    outputPath: z.string().min(2),
    format: z.enum(["splat", "ply"]).default("splat"),
    allowedRoot: z.string().min(2).optional(),
    dinov3Dir: z.string().min(2).optional(),
    flux2Dir: z.string().min(2).optional(),
    steps: z.number().int().min(1).max(200).default(50),
    seed: z.number().int().min(0).max(2_147_483_647).default(0),
  })
  .strict();

export type IdolSplatRequest = z.input<typeof idolSplatRequestSchema>;

export interface IdolSplatResult {
  outputPath: string;
  format: "splat" | "ply";
  gaussianCount: number;
  bounds: SplatBounds;
  modelId: string;
  sha256: string;
}

export interface IdolSplatOptions {
  workerScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
}

export class IdolSplatError extends ImageWorkerError {
  readonly missingDependencies: string[];
  readonly missingEncoders: string[];

  constructor(
    code: string,
    message: string,
    extra: { missingDependencies?: string[]; missingEncoders?: string[] } = {},
  ) {
    super(code, message);
    this.name = "IdolSplatError";
    this.missingDependencies = extra.missingDependencies ?? [];
    this.missingEncoders = extra.missingEncoders ?? [];
  }
}

export class IdolSplatService {
  private readonly workerScriptPath: string;

  constructor(options: { workerScriptPath?: string } = {}) {
    this.workerScriptPath = options.workerScriptPath ?? DEFAULT_IDOL_WORKER_PATH;
  }

  async reconstruct(rawRequest: IdolSplatRequest, options: IdolSplatOptions = {}): Promise<IdolSplatResult> {
    const parsed = idolSplatRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new IdolSplatError("invalid-request", parsed.error.issues[0]?.message ?? "Invalid IDOL reconstruction request.");
    }
    const req = parsed.data;
    if (!req.outputPath.toLowerCase().endsWith(`.${req.format}`)) {
      throw new IdolSplatError("invalid-output-extension", `outputPath must end with .${req.format}: ${req.outputPath}`);
    }

    let resolvedInput: string;
    let resolvedOutput: string;
    try {
      resolvedInput = await assertContainedExistingFile(req.inputImagePath, req.allowedRoot, "inputImagePath");
      resolvedOutput = await assertContainedOutputPath(req.outputPath, req.allowedRoot, "outputPath");
    } catch (err) {
      if (err instanceof ImageWorkerError) throw new IdolSplatError(err.code, err.message);
      throw err;
    }

    const args = [
      "--model-dir", req.modelDir,
      "--input-image", resolvedInput,
      "--output", resolvedOutput,
      "--format", req.format,
      "--steps", String(req.steps),
      "--seed", String(req.seed),
      ...(req.allowedRoot ? ["--allowed-root", req.allowedRoot] : []),
      ...(req.dinov3Dir ? ["--dinov3-dir", req.dinov3Dir] : []),
      ...(req.flux2Dir ? ["--flux2-dir", req.flux2Dir] : []),
    ];

    logger.debug(undefined, "Starting offline IDOL 3D reconstruction", { format: req.format, steps: req.steps });

    const run = await runIsolatedPythonWorker({
      pythonPath: req.pythonPath,
      scriptPath: options.workerScriptPath ?? this.workerScriptPath,
      args,
      ...(options.env ? { env: options.env } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
    }).catch((err: unknown) => {
      if (err instanceof ImageWorkerError) throw new IdolSplatError(err.code, err.message);
      throw err;
    });

    const err = [...run.events].reverse().find((e) => e.event === "error");
    if (run.code !== 0 || err) {
      const code = typeof err?.errorCode === "string" ? err.errorCode : "idol-worker-failed";
      const message = typeof err?.message === "string"
        ? err.message
        : `IDOL worker failed with exit code ${String(run.code)}. ${run.stderr}`.trim();
      const missingDependencies = Array.isArray(err?.missingDependencies)
        ? err.missingDependencies.map((v) => String(v))
        : [];
      const missingEncoders = Array.isArray(err?.missingEncoders)
        ? err.missingEncoders.map((v) => String(v))
        : [];
      throw new IdolSplatError(code, message, { missingDependencies, missingEncoders });
    }

    const done = [...run.events].reverse().find((e) => e.event === "done");
    if (!done || done.ok !== true) {
      throw new IdolSplatError("missing-done-event", "IDOL worker finished without completion metadata.");
    }

    const bytes = new Uint8Array(await readFile(resolvedOutput));
    const verified = verifyGaussianOutput(bytes, req.format);

    return {
      outputPath: resolvedOutput,
      format: req.format,
      gaussianCount: verified.gaussianCount,
      bounds: verified.bounds,
      modelId: String(done.modelId ?? "speridlabs/idol"),
      sha256: await fileSha256(resolvedOutput),
    };
  }
}
