// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import { spawn, type ChildProcessByStdio } from "node:child_process";
import { constants } from "node:fs";
import { access, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { delimiter, dirname, isAbsolute, join, resolve } from "node:path";
import type { Readable } from "node:stream";
import { fileURLToPath } from "node:url";
import { TRAIN_WORKER_DIR_ENV } from "@orvlet/shared/document-parser-models";
import { z } from "zod";
import { readAddonPython } from "../media-creation/documentParserRoutes.js";
import { sha256Hex } from "./omniVoiceConsent.js";
import type { OmniVoiceRunner, QwenForcedAlignerRunner } from "./omniSpeechRunnerTypes.js";

const DEFAULT_SPEECH_TIMEOUT_MS = 180_000;
const MAX_STDOUT_BYTES = 2 << 20;
const MAX_STDERR_BYTES = 4096;
const PROXY_ENV_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const SYSTEM_PYTHON_FALLBACKS = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3"] as const;
const ANSI_ESCAPE_PATTERN = /\u001b\[[0-9;?]*[A-Za-z]/gu;
const synthesisMetadata = z.object({
  elapsedMs: z.number().nonnegative(),
  loadMs: z.number().nonnegative(),
  sha256: z.string(),
  sampleRate: z.literal(24000),
});
const alignmentMetadata = z.object({
  durationSeconds: z.number().positive(),
  words: z.array(z.object({
    word: z.string(),
    startMs: z.number().int().nonnegative().nullable(),
    endMs: z.number().int().nonnegative().nullable(),
    matched: z.boolean(),
  }).refine((entry) => entry.matched
    ? entry.startMs !== null && entry.endMs !== null
    : entry.startMs === null && entry.endMs === null)),
});
export class MissingSpeechDependency extends Error {}

export function buildOfflineSpeechWorkerEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _nodeOptions, ...rest } = baseEnv;
  const env: NodeJS.ProcessEnv = {
    ...rest,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    PYTHONUNBUFFERED: "1",
  };
  for (const key of PROXY_ENV_KEYS) delete env[key];
  return env;
}

async function isExecutablePython(candidate: string | undefined): Promise<boolean> {
  if (!candidate || !isAbsolute(candidate)) return false;
  try {
    const info = await stat(candidate);
    if (!info.isFile()) return false;
    await access(candidate, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function resolveSpeechPython(env: NodeJS.ProcessEnv, dataRoot: string): Promise<string> {
  const explicitOverride = env.ORVLET_SPEECH_PYTHON?.trim() || env.ORVLET_AUDIO_PYTHON?.trim();
  if (explicitOverride) {
    if (await isExecutablePython(explicitOverride)) return explicitOverride;
    throw new MissingSpeechDependency("The selected speech Python interpreter is unavailable.");
  }
  const addonPython = await readAddonPython(dataRoot);
  if (await isExecutablePython(addonPython)) return addonPython!;
  const pathCandidates = (env.PATH ?? "")
    .split(delimiter)
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && isAbsolute(entry))
    .map((entry) => join(entry, "python3"));
  for (const candidate of [...pathCandidates, ...SYSTEM_PYTHON_FALLBACKS]) {
    if (await isExecutablePython(candidate)) return candidate;
  }
  throw new MissingSpeechDependency("Local speech Python or bundled train-worker directory is unavailable.");
}

async function resolveSpeechWorkerScript(env: NodeJS.ProcessEnv): Promise<string> {
  const workerDir = env[TRAIN_WORKER_DIR_ENV]?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), "../../../desktop/native/train-worker");
  const worker = join(workerDir, "orvlet_omni_speech.py");
  await access(worker, constants.R_OK).catch(() => {
    throw new MissingSpeechDependency("Bundled OmniVoice speech worker is missing.");
  });
  return worker;
}

function sanitizeStderrTail(raw: string): string {
  const cleaned = raw.replace(ANSI_ESCAPE_PATTERN, "").replace(/[\u0000-\u001f\u007f]+/gu, " ").trim();
  return cleaned.length > 400 ? `...${cleaned.slice(-400)}` : cleaned;
}

function killWorkerProcessGroup(child: ChildProcessByStdio<null, Readable, Readable>, sig: NodeJS.Signals): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    // Ignore errors when the worker process already exited.
  }
}

async function runSpeechWorker(
  python: string,
  worker: string,
  mode: string,
  request: string,
  env: NodeJS.ProcessEnv,
  signal?: AbortSignal,
): Promise<string> {
  if (signal?.aborted) throw new Error("Local speech inference was cancelled.");
  const rawTimeout = Number(env.ORVLET_SPEECH_TIMEOUT_MS);
  const timeoutMs = Number.isFinite(rawTimeout) && rawTimeout > 0 ? rawTimeout : DEFAULT_SPEECH_TIMEOUT_MS;
  return new Promise<string>((resolveOut, rejectOut) => {
    const child = spawn(python, ["-I", worker, mode, request], {
      env: buildOfflineSpeechWorkerEnv(env),
      stdio: ["ignore", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
    });
    let stdout = "";
    let stdoutBytes = 0;
    let stderrTail = "";
    let settled = false;
    let timedOut = false;
    let escalatedTimer: ReturnType<typeof setTimeout> | null = null;

    const finish = (err: Error | null, output?: string): void => {
      if (settled) return;
      settled = true;
      clearTimeout(timeoutTimer);
      if (escalatedTimer) clearTimeout(escalatedTimer);
      signal?.removeEventListener("abort", onAbort);
      if (err) rejectOut(err);
      else resolveOut(output ?? "");
    };

    const terminate = (): void => {
      killWorkerProcessGroup(child, "SIGTERM");
      escalatedTimer = setTimeout(() => killWorkerProcessGroup(child, "SIGKILL"), 500);
    };

    const onAbort = (): void => {
      terminate();
      finish(new Error("Local speech inference was cancelled."));
    };

    const timeoutTimer = setTimeout(() => {
      timedOut = true;
      terminate();
    }, timeoutMs);
    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.on("data", (chunk: Buffer) => {
      stdoutBytes += chunk.byteLength;
      if (stdoutBytes > MAX_STDOUT_BYTES) {
        terminate();
        finish(new Error("Local speech worker exceeded stdout buffer limit."));
        return;
      }
      stdout += chunk.toString("utf8");
    });

    child.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-MAX_STDERR_BYTES);
    });

    child.on("error", (err) => {
      finish(new Error(`Local speech worker failed to start: ${err.message}`));
    });

    child.on("close", (code, sig) => {
      if (settled) return;
      if (code === 0) {
        finish(null, stdout);
        return;
      }
      const status = timedOut ? `timed out after ${timeoutMs}ms` : `exit ${String(code ?? sig ?? "unknown")}`;
      const detail = sanitizeStderrTail(stderrTail);
      finish(new Error(`Local speech inference failed (${status})${detail ? `: ${detail}` : "."}`));
    });
  });
}

async function invoke(mode: string, dir: string, job: object, env: NodeJS.ProcessEnv, dataRoot: string, signal?: AbortSignal): Promise<unknown> {
  const python = await resolveSpeechPython(env, dataRoot);
  const worker = await resolveSpeechWorkerScript(env);
  const request = join(dir, "job.json");
  await writeFile(request, JSON.stringify(job), { mode: 0o600 });
  const stdout = await runSpeechWorker(python, worker, mode, request, env, signal);
  const response: unknown = JSON.parse(stdout);
  const missing = z.object({ missingDependency: z.string() }).safeParse(response);
  if (missing.success) throw new MissingSpeechDependency(`Missing speech Python dependency: ${missing.data.missingDependency}.`);
  return response;
}

export function createOmniSpeechRunner(dataRoot: string): OmniVoiceRunner & QwenForcedAlignerRunner {
  return {
    async synthesize(input, signal) {
      const dir = await mkdtemp(join(tmpdir(), "orvlet-omni-"));
      try {
        const { offlineEnv, referenceAudioPath, referenceSha256, ...job } = input;
        const wavPath = join(dir, "result.wav");
        let reference: string | undefined;
        if (referenceAudioPath) {
          const bytes = await readFile(referenceAudioPath);
          if (sha256Hex(bytes) !== referenceSha256) throw new Error("Verified voice reference changed.");
          reference = join(dir, "reference.wav");
          await writeFile(reference, bytes);
        }
        const raw = await invoke("omnivoice", dir, { ...job, referenceAudioPath: reference, wavPath }, offlineEnv, dataRoot, signal);
        const result = synthesisMetadata.parse(raw);
        const wavBytes = await readFile(wavPath);
        if (sha256Hex(wavBytes) !== result.sha256) throw new Error("Speech worker WAV digest mismatch.");
        return { wavBytes, elapsedSeconds: result.elapsedMs / 1000, loadSeconds: result.loadMs / 1000 };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
    async align(input, signal) {
      const dir = await mkdtemp(join(tmpdir(), "orvlet-align-"));
      try {
        const wavPath = join(dir, "input.wav");
        await writeFile(wavPath, input.audio);
        const raw = await invoke("forced-align", dir, { wavPath, modelDir: input.modelDir, transcript: input.transcript,
          words: input.words, language: input.languageHint?.qwenLanguageName }, input.offlineEnv, dataRoot, signal);
        const result = alignmentMetadata.parse(raw);
        return { durationSeconds: result.durationSeconds, detectedLanguage: input.languageHint?.bcp47 ?? "und",
          words: result.words.map(({ word, startMs, endMs }) => ({ text: word,
            startSeconds: startMs === null ? null : startMs / 1000, endSeconds: endMs === null ? null : endMs / 1000 })) };
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    },
  };
}
