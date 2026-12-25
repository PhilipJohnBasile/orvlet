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

const logger = createServiceLogger("ltx-video-worker");
const DEFAULT_VIDEO_WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "orvlet_video_worker.py");

export const ltxVideoRequestSchema = z
  .object({
    pythonPath: z.string().min(2),
    modelDir: z.string().min(2),
    prompt: z.string().trim().min(1).max(4000),
    negativePrompt: z.string().max(2000).optional(),
    outputPath: z.string().min(2).refine((p) => p.toLowerCase().endsWith(".mp4"), "outputPath must end with .mp4"),
    allowedRoot: z.string().min(2).optional(),
    referenceImagePath: z.string().min(2).optional(),
    width: z.number().int().min(256).max(1920).refine((n) => n % 32 === 0, "width must be divisible by 32").default(704),
    height: z.number().int().min(256).max(1088).refine((n) => n % 32 === 0, "height must be divisible by 32").default(512),
    numFrames: z.number().int().min(9).max(257).refine((n) => (n - 1) % 8 === 0, "numFrames must follow 8k + 1").default(25),
    fps: z.number().min(1).max(60).default(24),
    steps: z.number().int().min(1).max(100).default(20),
    guidanceScale: z.number().min(0).max(20).default(3.5),
    seed: z.number().int().min(0).max(2_147_483_647).default(0),
    device: z.enum(["auto", "mps", "cuda", "cpu"]).default("auto"),
  })
  .strict();

export type LtxVideoRequest = z.input<typeof ltxVideoRequestSchema>;

export interface LtxVideoResult {
  outputPath: string;
  width: number;
  height: number;
  numFrames: number;
  fps: number;
  durationSeconds: number;
  modelId: string;
  sha256: string;
  progressSteps: number[];
}

export interface LtxVideoWorkerOptions {
  workerScriptPath?: string;
  env?: NodeJS.ProcessEnv;
  timeoutMs?: number;
  signal?: AbortSignal;
  onProgress?: (event: { step: number; totalSteps: number; fraction: number }) => void;
}

export class LtxVideoWorkerError extends ImageWorkerError {
  constructor(code: string, message: string) {
    super(code, message);
    this.name = "LtxVideoWorkerError";
  }
}

function hasMp4Header(bytes: Uint8Array): boolean {
  if (bytes.byteLength < 12) return false;
  const box = Buffer.from(bytes.subarray(4, 8)).toString("ascii");
  return box === "ftyp";
}

export class LtxVideoWorkerService {
  private readonly workerScriptPath: string;

  constructor(options: { workerScriptPath?: string } = {}) {
    this.workerScriptPath = options.workerScriptPath ?? DEFAULT_VIDEO_WORKER_PATH;
  }

  async generate(rawRequest: LtxVideoRequest, options: LtxVideoWorkerOptions = {}): Promise<LtxVideoResult> {
    const parsed = ltxVideoRequestSchema.safeParse(rawRequest);
    if (!parsed.success) {
      throw new LtxVideoWorkerError("invalid-request", parsed.error.issues[0]?.message ?? "Invalid LTX-Video request.");
    }
    const req = parsed.data;
    let resolvedOutput: string;
    let resolvedRef: string | undefined;
    try {
      resolvedOutput = await assertContainedOutputPath(req.outputPath, req.allowedRoot, "outputPath");
      resolvedRef = req.referenceImagePath
        ? await assertContainedExistingFile(req.referenceImagePath, req.allowedRoot, "referenceImagePath")
        : undefined;
    } catch (err) {
      if (err instanceof ImageWorkerError) throw new LtxVideoWorkerError(err.code, err.message);
      throw err;
    }

    const args = [
      "--model-dir", req.modelDir,
      "--prompt", req.prompt,
      "--output", resolvedOutput,
      "--width", String(req.width),
      "--height", String(req.height),
      "--num-frames", String(req.numFrames),
      "--fps", String(req.fps),
      "--steps", String(req.steps),
      "--guidance-scale", String(req.guidanceScale),
      "--seed", String(req.seed),
      "--device", req.device,
      ...(req.allowedRoot ? ["--allowed-root", req.allowedRoot] : []),
      ...(req.negativePrompt !== undefined ? ["--negative-prompt", req.negativePrompt] : []),
      ...(resolvedRef ? ["--reference-image", resolvedRef] : []),
    ];

    logger.debug(undefined, "Starting offline LTX-Video worker", {
      width: req.width,
      height: req.height,
      numFrames: req.numFrames,
      fps: req.fps,
    });

    const progressSteps: number[] = [];
    const run = await runIsolatedPythonWorker({
      pythonPath: req.pythonPath,
      scriptPath: options.workerScriptPath ?? this.workerScriptPath,
      args,
      ...(options.env ? { env: options.env } : {}),
      ...(options.timeoutMs ? { timeoutMs: options.timeoutMs } : {}),
      ...(options.signal ? { signal: options.signal } : {}),
      onEvent: (event) => {
        if (event.event === "progress" && typeof event.step === "number" && typeof event.totalSteps === "number") {
          progressSteps.push(event.step);
          const fraction = typeof event.fraction === "number" ? event.fraction : event.step / Math.max(1, event.totalSteps);
          options.onProgress?.({ step: event.step, totalSteps: event.totalSteps, fraction });
        }
      },
    });

    const err = [...run.events].reverse().find((e) => e.event === "error");
    if (run.code !== 0 || err) {
      const code = typeof err?.errorCode === "string" ? err.errorCode : "video-worker-failed";
      const message = typeof err?.message === "string"
        ? err.message
        : `LTX-Video worker exited with code ${String(run.code)}. ${run.stderr}`.trim();
      throw new LtxVideoWorkerError(code, message);
    }

    const done = [...run.events].reverse().find((e) => e.event === "done");
    if (!done || done.ok !== true) {
      throw new LtxVideoWorkerError("missing-done-event", "LTX-Video worker exited without completion metadata.");
    }

    const mp4Bytes = new Uint8Array(await readFile(resolvedOutput));
    if (!hasMp4Header(mp4Bytes)) {
      throw new LtxVideoWorkerError("invalid-mp4-output", `Generated video file is not a valid MP4 container: ${resolvedOutput}`);
    }

    return {
      outputPath: resolvedOutput,
      width: Number(done.width ?? req.width),
      height: Number(done.height ?? req.height),
      numFrames: Number(done.numFrames ?? req.numFrames),
      fps: Number(done.fps ?? req.fps),
      durationSeconds: Number(done.durationSeconds ?? Number((req.numFrames / req.fps).toFixed(3))),
      modelId: String(done.modelId ?? "Lightricks/LTX-Video"),
      sha256: await fileSha256(resolvedOutput),
      progressSteps,
    };
  }
}
