// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Persistent offline stdio JSON-lines Python worker client for cache-aware streaming edge ASR
// (row #3276, specs/omni-speech-and-streaming-asr.md). Async I/O only; zero network egress.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  StreamingAsrEngineAdapter,
  StreamingAsrStepRequest,
  StreamingAsrStepResult,
  StreamingEdgeAsrModelId,
} from "./streamingEdgeAsrCatalog.js";

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const WORKER_SCRIPT_NAME = "orvlet_streaming_asr.py";
const DEFAULT_INIT_TIMEOUT_MS = 120_000;
const DEFAULT_STEP_TIMEOUT_MS = 60_000;

export interface StreamingAsrWorkerRuntime {
  readonly pythonPath: string;
  readonly workerScriptPath: string;
  readonly offlineEnv: NodeJS.ProcessEnv;
}

export interface StreamingAsrWorkerCacheState {
  readonly child: ChildProcessWithoutNullStreams;
  readonly modelId: StreamingEdgeAsrModelId;
  readonly send: <T extends Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) => Promise<T>;
  readonly close: () => Promise<void>;
}

async function isExecutableFile(path: string | undefined): Promise<boolean> {
  if (!path || !isAbsolute(path)) return false;
  try {
    const info = await stat(path);
    if (!info.isFile()) return false;
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function isExistingFile(path: string | undefined): Promise<boolean> {
  if (!path || !isAbsolute(path)) return false;
  try {
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function readAddonPython(dataRoot: string): Promise<string | undefined> {
  try {
    const raw = JSON.parse(await readFile(join(dataRoot, "training", "addon.json"), "utf8")) as { python?: unknown };
    return typeof raw.python === "string" && isAbsolute(raw.python) ? raw.python : undefined;
  } catch {
    return undefined;
  }
}

export function buildOfflineStreamingAsrEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _nodeOptions, ...rest } = baseEnv;
  const env: NodeJS.ProcessEnv = {
    ...rest,
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    PYTHONUNBUFFERED: "1",
  };
  for (const key of PROXY_KEYS) delete env[key];
  return env;
}

export async function resolveStreamingAsrWorkerRuntime(options: {
  readonly dataRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly pythonPath?: string | undefined;
  readonly workerScriptPath?: string | undefined;
}): Promise<StreamingAsrWorkerRuntime | null> {
  const env = options.env ?? process.env;
  const pythonCandidates = [
    options.pythonPath?.trim(),
    env.ORVLET_STREAMING_ASR_PYTHON?.trim(),
    env.ORVLET_AUDIO_PYTHON?.trim(),
    await readAddonPython(options.dataRoot),
    env.ORVLET_TRAIN_PYTHON?.trim(),
  ];
  let pythonPath: string | undefined;
  for (const candidate of pythonCandidates) {
    if (await isExecutableFile(candidate)) {
      pythonPath = candidate;
      break;
    }
  }
  if (!pythonPath) return null;

  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const workerDir = env.ORVLET_TRAIN_WORKER_DIR?.trim();
  const scriptCandidates = [
    options.workerScriptPath?.trim(),
    env.ORVLET_STREAMING_ASR_TOOL?.trim(),
    workerDir && isAbsolute(workerDir) ? join(workerDir, WORKER_SCRIPT_NAME) : undefined,
    resolve(moduleDir, "../../../desktop/native/train-worker", WORKER_SCRIPT_NAME),
  ];
  let workerScriptPath: string | undefined;
  for (const candidate of scriptCandidates) {
    if (await isExistingFile(candidate)) {
      workerScriptPath = candidate;
      break;
    }
  }
  if (!workerScriptPath) return null;

  return {
    pythonPath,
    workerScriptPath,
    offlineEnv: buildOfflineStreamingAsrEnv(env),
  };
}

function killWorkerGroup(child: ChildProcessWithoutNullStreams, sig: NodeJS.Signals): void {
  try {
    if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig);
    else child.kill(sig);
  } catch {
    // Worker already exited.
  }
}

function spawnWorkerTransport(runtime: StreamingAsrWorkerRuntime): {
  readonly child: ChildProcessWithoutNullStreams;
  readonly send: <T extends Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) => Promise<T>;
  readonly close: () => Promise<void>;
} {
  const child = spawn(runtime.pythonPath, ["-E", "-s", "-B", runtime.workerScriptPath], {
    env: runtime.offlineEnv,
    stdio: ["pipe", "pipe", "pipe"],
    shell: false,
    detached: process.platform !== "win32",
  });

  let nextId = 1;
  let stdoutBuffer = "";
  let stderrTail = "";
  let exited = false;
  let terminatedBySignal = false;
  let closeReason: Error | null = null;
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void; cleanup: () => void }>();

  const forceKillGroup = (): void => {
    terminatedBySignal = true;
    killWorkerGroup(child, "SIGTERM");
    setTimeout(() => {
      if (!exited) killWorkerGroup(child, "SIGKILL");
    }, 300).unref();
  };

  const failAll = (err: Error): void => {
    closeReason = closeReason ?? err;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  };

  child.stderr.on("data", (chunk: Buffer) => {
    stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4_096);
  });

  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    let newlineIndex = stdoutBuffer.indexOf("\n");
    while (newlineIndex >= 0) {
      const line = stdoutBuffer.slice(0, newlineIndex).trim();
      stdoutBuffer = stdoutBuffer.slice(newlineIndex + 1);
      newlineIndex = stdoutBuffer.indexOf("\n");
      if (!line.startsWith("{")) continue;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(line) as Record<string, unknown>;
      } catch {
        continue;
      }
      const id = typeof parsed.id === "number" ? parsed.id : undefined;
      if (id === undefined) continue;
      const entry = pending.get(id);
      if (!entry) continue;
      pending.delete(id);
      entry.cleanup();
      if (parsed.ok === true) {
        entry.resolve(parsed);
      } else {
        const msg = typeof parsed.error === "string" ? parsed.error : "Streaming ASR worker request failed.";
        entry.reject(new Error(msg));
      }
    }
  });

  child.on("error", (err) => {
    exited = true;
    failAll(err);
  });

  child.on("close", (code, sig) => {
    exited = true;
    const detail = stderrTail.trim();
    failAll(new Error(`Streaming ASR worker exited (code=${String(code)}, signal=${String(sig)})${detail ? `: ${detail}` : ""}`));
  });

  const send = <T extends Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> => {
    if (exited || closeReason) {
      return Promise.reject(closeReason ?? new Error("Streaming ASR worker is closed."));
    }
    if (signal?.aborted) {
      return Promise.reject(new Error("Streaming ASR session was cancelled."));
    }
    const id = nextId++;
    return new Promise<T>((resolveReq, rejectReq) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        pending.delete(id);
        cleanup();
        forceKillGroup();
        rejectReq(new Error("Streaming ASR session was cancelled."));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      timer = setTimeout(() => {
        pending.delete(id);
        cleanup();
        forceKillGroup();
        rejectReq(new Error(`Streaming ASR worker timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(id, {
        resolve: (value) => resolveReq(value as T),
        reject: rejectReq,
        cleanup,
      });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (err) => {
        if (err) {
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            entry.cleanup();
            entry.reject(err);
          }
        }
      });
    });
  };

  const close = async (): Promise<void> => {
    if (!exited) {
      if (!terminatedBySignal) {
        await send({ op: "dispose" }, 3_000).catch(() => undefined);
      }
      try {
        child.stdin.end();
      } catch {
        // Ignore broken pipe on shutdown.
      }
      if (!exited) {
        killWorkerGroup(child, "SIGTERM");
        await new Promise<void>((done) => {
          const killTimer = setTimeout(() => {
            if (!exited) killWorkerGroup(child, "SIGKILL");
            done();
          }, 1_000);
          child.once("close", () => {
            clearTimeout(killTimer);
            done();
          });
        });
      }
    }
  };

  return { child, send, close };
}

/** Creates the production persistent stdio Python worker adapter for streaming edge ASR. */
export function createStreamingEdgeAsrWorkerEngine(runtime: StreamingAsrWorkerRuntime): StreamingAsrEngineAdapter<StreamingAsrWorkerCacheState> {
  return {
    async init(input) {
      const transport = spawnWorkerTransport(runtime);
      try {
        await transport.send(
          {
            op: "init",
            modelId: input.modelId,
            modelDir: input.modelDir,
            chunkLatencyMs: input.chunkLatencyMs,
            sampleRate: input.sampleRate,
            ...(input.language ? { language: input.language } : {}),
          },
          DEFAULT_INIT_TIMEOUT_MS,
        );
        return { ...transport, modelId: input.modelId };
      } catch (error) {
        await transport.close().catch(() => undefined);
        throw error;
      }
    },

    async step(request: StreamingAsrStepRequest<StreamingAsrWorkerCacheState>, signal?: AbortSignal): Promise<StreamingAsrStepResult<StreamingAsrWorkerCacheState>> {
      const response = await request.cacheState.send<{
        partialText?: unknown;
        finalizedText?: unknown;
        isEndpoint?: unknown;
        reprocessedBytes?: unknown;
        processedSamples?: unknown;
        cacheFramesReused?: unknown;
      }>(
        {
          op: "step",
          sequence: request.sequence,
          startSample: request.startSample,
          endSample: request.endSample,
          isFinal: request.isFinal,
          pcm16Base64: Buffer.from(request.pcm16Chunk.buffer, request.pcm16Chunk.byteOffset, request.pcm16Chunk.byteLength).toString("base64"),
        },
        DEFAULT_STEP_TIMEOUT_MS,
        signal,
      );
      return {
        nextCacheState: request.cacheState,
        ...(typeof response.partialText === "string" ? { partialText: response.partialText } : {}),
        ...(typeof response.finalizedText === "string" ? { finalizedText: response.finalizedText } : {}),
        ...(typeof response.isEndpoint === "boolean" ? { isEndpoint: response.isEndpoint } : {}),
        ...(typeof response.reprocessedBytes === "number" && Number.isFinite(response.reprocessedBytes)
          ? { reprocessedBytes: Math.max(0, Math.trunc(response.reprocessedBytes)) }
          : {}),
        ...(typeof response.processedSamples === "number" && Number.isFinite(response.processedSamples)
          ? { processedSamples: Math.max(0, Math.trunc(response.processedSamples)) }
          : {}),
        ...(typeof response.cacheFramesReused === "number" && Number.isFinite(response.cacheFramesReused)
          ? { cacheFramesReused: Math.max(0, Math.trunc(response.cacheFramesReused)) }
          : {}),
      };
    },

    async dispose(cacheState) {
      await cacheState.close();
    },
  };
}
