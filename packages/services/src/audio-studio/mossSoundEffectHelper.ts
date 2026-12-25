// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@orvlet/shared/music-arrangement";
import { z } from "zod";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { runAudioProcess, stderrTail } from "./audioProcess.js";
import { buildOfflineAudioWorkerEnv } from "./yue2Helper.js";

const logger = createServiceLogger("moss-soundeffect-worker");
export const MOSS_SFX_MODEL_ID = "OpenMOSS-Team/MOSS-SoundEffect";
const DEFAULT_AUDIO_WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "orvlet_audio_worker.py");

export const mossSoundEffectRequestSchema = z
  .object({
    pythonPath: z.string().min(2),
    modelDir: z.string().min(2),
    codecDir: z.string().min(2).optional(),
    prompt: z.string().trim().min(1).max(1000),
    seconds: z.number().min(0.5).max(60).default(4),
    tokens: z.number().int().min(8).max(1024).optional(),
    seed: z.number().int().min(0).max(2_147_483_647).default(0),
    outputWavPath: z.string().min(2),
  })
  .strict();

export type MossSoundEffectRequest = z.input<typeof mossSoundEffectRequestSchema>;

export interface MossSoundEffectResult {
  wavBytes: Uint8Array;
  sampleRate: number;
  frames: number;
  seconds: number;
  tokens: number;
  modelId: string;
  sha256: string;
}

export class MossSoundEffectError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "MossSoundEffectError";
  }
}

export async function runMossSoundEffect(
  rawRequest: MossSoundEffectRequest,
  options: { workerScriptPath?: string; env?: Record<string, string | undefined>; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<MossSoundEffectResult> {
  const parsed = mossSoundEffectRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    throw new MossSoundEffectError("invalid-request", parsed.error.issues[0]?.message ?? "Invalid MOSS-SoundEffect request.");
  }
  const req = parsed.data;
  const workerPath = options.workerScriptPath ?? DEFAULT_AUDIO_WORKER_PATH;
  logger.debug(undefined, "Running MOSS-SoundEffect offline generation", { seconds: req.seconds });

  const run = await runAudioProcess({
    file: req.pythonPath,
    args: [
      "-I",
      workerPath,
      "moss-soundeffect",
      "--model-dir", req.modelDir,
      ...(req.codecDir ? ["--codec-dir", req.codecDir] : []),
      "--prompt", req.prompt,
      "--seconds", String(req.seconds),
      ...(req.tokens !== undefined ? ["--tokens", String(req.tokens)] : []),
      "--seed", String(req.seed),
      "--output", req.outputWavPath,
    ],
    env: buildOfflineAudioWorkerEnv(options.env),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? 15 * 60_000,
  });

  const errorEvent = [...run.events].reverse().find((e) => e.event === "error");
  if (run.code !== 0 || errorEvent) {
    const code = typeof errorEvent?.errorCode === "string" ? errorEvent.errorCode : "moss-sfx-failed";
    const message = typeof errorEvent?.message === "string"
      ? errorEvent.message
      : `MOSS-SoundEffect exited with code ${String(run.code)}. ${stderrTail(run.stderr)}`.trim();
    throw new MossSoundEffectError(code, message);
  }

  const done = [...run.events].reverse().find((e) => e.event === "done");
  if (!done || done.ok !== true) {
    throw new MossSoundEffectError("missing-done-event", "MOSS-SoundEffect worker exited without completion metadata.");
  }

  const wavBytes = new Uint8Array(await readFile(req.outputWavPath));
  const parsedWav = parseWav(wavBytes);
  return {
    wavBytes,
    sampleRate: parsedWav.sampleRate,
    frames: parsedWav.frames,
    seconds: Number(done.seconds ?? parsedWav.frames / parsedWav.sampleRate),
    tokens: Number(done.tokens ?? req.tokens ?? 0),
    modelId: String(done.modelId ?? MOSS_SFX_MODEL_ID),
    sha256: String(done.sha256 ?? ""),
  };
}
