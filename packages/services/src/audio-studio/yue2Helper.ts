// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseWav } from "@orvlet/shared/music-arrangement";
import { z } from "zod";
import { createServiceLogger } from "../logger/serviceLogger.js";
import { runAudioProcess, stderrTail } from "./audioProcess.js";

const logger = createServiceLogger("yue2-audio-worker");
export const YUE2_MODEL_ID = "m-a-p/YuE2-3B";
export const YUE2_LICENSE = "CC-BY-NC-4.0 (YuE2-3B weights; non-commercial use only)";
export const YUE2_MAX_SECONDS = 300;
const DEFAULT_AUDIO_WORKER_PATH = join(dirname(fileURLToPath(import.meta.url)), "orvlet_audio_worker.py");

export const yue2GenerationRequestSchema = z
  .object({
    pythonPath: z.string().min(2),
    modelDir: z.string().min(2),
    /** yue2.cpp's built yue-synth binary. */
    synthPath: z.string().min(2),
    /** The song's melody score as YuE2 melody ABC; empty lets the model write its own. */
    abc: z.string().max(200_000).default(""),
    /** Where the request, the score file and the raw render are written. */
    workDir: z.string().min(2),
    prompt: z.string().trim().min(1).max(2000),
    lyrics: z.string().trim().min(1).max(8000),
    style: z.string().trim().max(500).default(""),
    bpm: z.number().min(20).max(300).default(120),
    seconds: z.number().min(1).max(YUE2_MAX_SECONDS).default(15),
    seed: z.number().int().min(0).max(2_147_483_647).default(0),
    outputWavPath: z.string().min(2),
  })
  .strict();

export type Yue2GenerationRequest = z.input<typeof yue2GenerationRequestSchema>;

export interface Yue2GenerationResult {
  wavBytes: Uint8Array;
  sampleRate: number;
  frames: number;
  seconds: number;
  vocals: true;
  scoreConditioned: boolean;
  scoreSung: string;
  weightsSha256: string;
  bpm: number;
  style: string;
  modelId: string;
  sha256: string;
}

export class Yue2WorkerError extends Error {
  constructor(
    readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "Yue2WorkerError";
  }
}

export function buildOfflineAudioWorkerEnv(baseEnv: Record<string, string | undefined> = process.env): Record<string, string | undefined> {
  const {
    NODE_OPTIONS: _nodeOptions,
    HTTP_PROXY: _hp,
    HTTPS_PROXY: _hps,
    ALL_PROXY: _ap,
    NO_PROXY: _np,
    http_proxy: _lhp,
    https_proxy: _lhps,
    all_proxy: _lap,
    no_proxy: _lnp,
    ...rest
  } = baseEnv;
  return {
    ...rest,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    DIFFUSERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    PYTHONDONTWRITEBYTECODE: "1",
    PYTHONUNBUFFERED: "1",
    NO_COLOR: "1",
  };
}

export async function runYue2VocalSynthesis(
  rawRequest: Yue2GenerationRequest,
  options: { workerScriptPath?: string; env?: Record<string, string | undefined>; signal?: AbortSignal; timeoutMs?: number } = {},
): Promise<Yue2GenerationResult> {
  const parsed = yue2GenerationRequestSchema.safeParse(rawRequest);
  if (!parsed.success) {
    throw new Yue2WorkerError("invalid-request", parsed.error.issues[0]?.message ?? "Invalid YuE2 vocal request.");
  }
  const req = parsed.data;
  const workerPath = options.workerScriptPath ?? DEFAULT_AUDIO_WORKER_PATH;
  const abcFile = req.abc.trim() ? join(req.workDir, "song-score.abc") : undefined;
  if (abcFile) await writeFile(abcFile, req.abc, "utf8");
  logger.debug(undefined, "Running YuE2 singing vocal synthesis", { bpm: req.bpm, seconds: req.seconds });

  const run = await runAudioProcess({
    file: req.pythonPath,
    args: [
      "-I",
      workerPath,
      "yue2",
      "--model-dir", req.modelDir,
      "--prompt", req.prompt,
      "--lyrics", req.lyrics,
      "--style", req.style,
      "--bpm", String(req.bpm),
      "--seconds", String(req.seconds),
      "--seed", String(req.seed),
      "--synth", req.synthPath,
      ...(abcFile ? ["--abc-file", abcFile] : []),
      "--vocals",
      "--output", req.outputWavPath,
    ],
    env: buildOfflineAudioWorkerEnv(options.env),
    ...(options.signal ? { signal: options.signal } : {}),
    timeoutMs: options.timeoutMs ?? 20 * 60_000,
  });

  const errorEvent = [...run.events].reverse().find((e) => e.event === "error");
  if (run.code !== 0 || errorEvent) {
    const code = typeof errorEvent?.errorCode === "string" ? errorEvent.errorCode : "yue2-failed";
    const message = typeof errorEvent?.message === "string"
      ? errorEvent.message
      : `YuE2 exited with code ${String(run.code)}. ${stderrTail(run.stderr)}`.trim();
    throw new Yue2WorkerError(code, message);
  }

  const done = [...run.events].reverse().find((e) => e.event === "done");
  if (!done || done.ok !== true || done.vocals !== true) {
    throw new Yue2WorkerError("missing-vocals-confirmation", "YuE2 worker finished without vocals=true confirmation.");
  }

  const wavBytes = new Uint8Array(await readFile(req.outputWavPath));
  const parsedWav = parseWav(wavBytes);
  return {
    wavBytes,
    sampleRate: parsedWav.sampleRate,
    frames: parsedWav.frames,
    seconds: Number(done.seconds ?? parsedWav.frames / parsedWav.sampleRate),
    vocals: true,
    scoreConditioned: done.scoreConditioned === true,
    scoreSung: typeof done.scoreSung === "string" ? done.scoreSung : "",
    weightsSha256: String(done.weightsSha256 ?? ""),
    bpm: Number(done.bpm ?? req.bpm),
    style: String(done.style ?? req.style),
    modelId: String(done.modelId ?? YUE2_MODEL_ID),
    sha256: String(done.sha256 ?? ""),
  };
}
