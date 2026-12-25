// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Persistent offline stdio JSON-lines Python worker client for LCO-Embedding-Omni-3B/7B
// (row #3277, specs/lco-omni-embeddings.md). Async I/O only; zero network egress.

import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { LcoOmniEmbeddingError, type DiscoveredLcoOmniCheckpoint, type LcoOmniInputItem } from "@orvlet/shared";
import { buildOfflineLcoRunnerEnv, type LcoOmniEmbeddingEngine } from "./lcoOmniDiscovery.js";

const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const WORKER_SCRIPT_NAME = "orvlet_lco_omni_embed.py";
const DEFAULT_INIT_TIMEOUT_MS = 180_000;
const DEFAULT_EMBED_TIMEOUT_MS = 120_000;

export interface LcoOmniWorkerRuntime {
  readonly pythonPath: string;
  readonly workerScriptPath: string;
  readonly offlineEnv: NodeJS.ProcessEnv;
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

export async function resolveLcoOmniWorkerRuntime(options: {
  readonly dataRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly pythonPath?: string | undefined;
  readonly workerScriptPath?: string | undefined;
}): Promise<LcoOmniWorkerRuntime | null> {
  const env = options.env ?? process.env;
  const pythonCandidates = [
    options.pythonPath?.trim(),
    env.ORVLET_LCO_OMNI_PYTHON?.trim(),
    env.ORVLET_EMBEDDING_PYTHON?.trim(),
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
    env.ORVLET_LCO_OMNI_TOOL?.trim(),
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

  const offlineEnv = buildOfflineLcoRunnerEnv(env);
  delete offlineEnv.NODE_OPTIONS;
  offlineEnv.HF_HUB_DISABLE_TELEMETRY = "1";
  offlineEnv.PYTHONUNBUFFERED = "1";
  for (const key of PROXY_KEYS) delete offlineEnv[key];

  return { pythonPath, workerScriptPath, offlineEnv };
}

function serializeInputItem(item: LcoOmniInputItem): Record<string, unknown> {
  if (item.modality === "text") {
    return { id: item.id, modality: "text", text: item.text };
  }
  const bytesBase64 = item.bytes
    ? Buffer.from(item.bytes.buffer, item.bytes.byteOffset, item.bytes.byteLength).toString("base64")
    : item.base64;
  return {
    id: item.id,
    modality: item.modality,
    mimeType: item.mimeType,
    ...(item.localPath !== undefined ? { localPath: item.localPath } : {}),
    ...(bytesBase64 !== undefined ? { bytesBase64 } : {}),
    ...(item.modality === "video" && item.frameCount !== undefined ? { frameCount: item.frameCount } : {}),
    ...(item.modality !== "image" && item.durationSeconds !== undefined ? { durationSeconds: item.durationSeconds } : {}),
  };
}

function killWorkerGroup(proc: ChildProcessWithoutNullStreams, sig: NodeJS.Signals): void {
  try {
    if (proc.pid && process.platform !== "win32") process.kill(-proc.pid, sig);
    else proc.kill(sig);
  } catch {
    // Worker already exited.
  }
}

/** Creates the production persistent offline Python worker engine for LCO-Embedding-Omni. */
export function createLcoOmniWorkerEngine(
  checkpoint: DiscoveredLcoOmniCheckpoint,
  runtime: LcoOmniWorkerRuntime,
): LcoOmniEmbeddingEngine {
  const modelDir = checkpoint.modelDir!;
  const checkpointIdentity = checkpoint.checkpointIdentity ?? `${checkpoint.modelId}:unhashed`;
  let child: ChildProcessWithoutNullStreams | null = null;
  let initPromise: Promise<void> | null = null;
  let nextId = 1;
  let stdoutBuffer = "";
  let stderrTail = "";
  let exited = false;
  let terminatedBySignal = false;
  let closeReason: Error | null = null;
  const pending = new Map<number, { resolve: (value: Record<string, unknown>) => void; reject: (err: Error) => void; cleanup: () => void }>();

  const failAll = (err: Error): void => {
    closeReason = closeReason ?? err;
    for (const [id, entry] of pending) {
      pending.delete(id);
      entry.cleanup();
      entry.reject(err);
    }
  };

  const terminateProc = async (proc: ChildProcessWithoutNullStreams | null): Promise<void> => {
    if (!proc || (proc === child && exited)) return;
    terminatedBySignal = true;
    killWorkerGroup(proc, "SIGTERM");
    await new Promise<void>((done) => {
      if (proc.exitCode !== null || proc.signalCode !== null) {
        done();
        return;
      }
      const killTimer = setTimeout(() => {
        if (proc.exitCode === null && proc.signalCode === null) killWorkerGroup(proc, "SIGKILL");
        done();
      }, 500);
      proc.once("close", () => {
        clearTimeout(killTimer);
        done();
      });
    });
  };

  const ensureChild = (): ChildProcessWithoutNullStreams => {
    if (child && !exited) return child;
    exited = false;
    terminatedBySignal = false;
    closeReason = null;
    stdoutBuffer = "";
    stderrTail = "";
    const proc = spawn(runtime.pythonPath, ["-E", "-s", "-B", runtime.workerScriptPath], {
      env: runtime.offlineEnv,
      stdio: ["pipe", "pipe", "pipe"],
      shell: false,
      detached: process.platform !== "win32",
    });
    proc.stderr.on("data", (chunk: Buffer) => {
      stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4_096);
    });
    proc.stdout.on("data", (chunk: Buffer) => {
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
          const msg = typeof parsed.error === "string" ? parsed.error : "LCO-Embedding-Omni worker request failed.";
          entry.reject(new LcoOmniEmbeddingError("invalid-input", msg));
        }
      }
    });
    proc.on("error", (err) => {
      if (child !== proc) return;
      exited = true;
      initPromise = null;
      failAll(new LcoOmniEmbeddingError("missing-dependency", err.message));
    });
    proc.on("close", (code, sig) => {
      if (child !== proc) return;
      exited = true;
      initPromise = null;
      const detail = stderrTail.trim();
      failAll(
        new LcoOmniEmbeddingError(
          "missing-dependency",
          `LCO-Embedding-Omni worker exited (code=${String(code)}, signal=${String(sig)})${detail ? `: ${detail}` : ""}`,
        ),
      );
    });
    child = proc;
    return proc;
  };

  const send = <T extends Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> => {
    if (signal?.aborted) return Promise.reject(new LcoOmniEmbeddingError("cancelled", "LCO-Embedding-Omni request was cancelled."));
    const proc = ensureChild();
    if (exited || closeReason) {
      return Promise.reject(closeReason ?? new LcoOmniEmbeddingError("missing-dependency", "LCO-Embedding-Omni worker is closed."));
    }
    const id = nextId++;
    return new Promise<T>((resolveReq, rejectReq) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => {
        pending.delete(id);
        cleanup();
        terminatedBySignal = true;
        killWorkerGroup(proc, "SIGTERM");
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) killWorkerGroup(proc, "SIGKILL");
        }, 300).unref();
        rejectReq(new LcoOmniEmbeddingError("cancelled", "LCO-Embedding-Omni request was cancelled."));
      };
      const cleanup = () => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener("abort", onAbort);
      };
      timer = setTimeout(() => {
        pending.delete(id);
        cleanup();
        terminatedBySignal = true;
        killWorkerGroup(proc, "SIGTERM");
        setTimeout(() => {
          if (proc.exitCode === null && proc.signalCode === null) killWorkerGroup(proc, "SIGKILL");
        }, 300).unref();
        rejectReq(new LcoOmniEmbeddingError("missing-dependency", `LCO-Embedding-Omni worker timed out after ${timeoutMs}ms.`));
      }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(id, {
        resolve: (value) => resolveReq(value as T),
        reject: rejectReq,
        cleanup,
      });
      proc.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (err) => {
        if (err) {
          const entry = pending.get(id);
          if (entry) {
            pending.delete(id);
            entry.cleanup();
            entry.reject(new LcoOmniEmbeddingError("missing-dependency", err.message));
          }
        }
      });
    });
  };

  const ensureInitialized = async (signal?: AbortSignal): Promise<void> => {
    if (signal?.aborted) throw new LcoOmniEmbeddingError("cancelled", "LCO-Embedding-Omni request was cancelled.");
    if (!initPromise) {
      const pendingInit = send({ op: "init", modelId: checkpoint.modelId, modelDir }, DEFAULT_INIT_TIMEOUT_MS, signal)
        .then(() => undefined)
        .catch(async (err) => {
          await terminateProc(child);
          if (initPromise === pendingInit) initPromise = null;
          throw err;
        });
      initPromise = pendingInit;
    }
    await initPromise;
  };

  return {
    modelId: checkpoint.modelId,
    nativeDimension: checkpoint.nativeDimension,
    checkpointIdentity,

    async embed(items, signal) {
      if (items.length === 0) return [];
      await ensureInitialized(signal);
      const response = await send<{ vectors?: unknown }>(
        {
          op: "embed",
          items: items.map(serializeInputItem),
        },
        DEFAULT_EMBED_TIMEOUT_MS,
        signal,
      );
      if (!Array.isArray(response.vectors) || response.vectors.length !== items.length) {
        throw new LcoOmniEmbeddingError("dimension-mismatch", "LCO-Embedding-Omni worker returned unexpected embedding vector count.");
      }
      return response.vectors.map((vec) => {
        if (!Array.isArray(vec) || vec.length !== checkpoint.nativeDimension || !vec.every((v) => typeof v === "number" && Number.isFinite(v))) {
          throw new LcoOmniEmbeddingError("dimension-mismatch", "LCO-Embedding-Omni worker returned malformed or wrong-dimension vector.");
        }
        return Float32Array.from(vec);
      });
    },

    async dispose() {
      const proc = child;
      if (!proc || exited) return;
      if (!terminatedBySignal) {
        await send({ op: "dispose" }, 3_000).catch(() => undefined);
      }
      try {
        proc.stdin.end();
      } catch {
        // Ignore broken pipe on shutdown.
      }
      if (!exited) {
        await terminateProc(proc);
      }
    },
  };
}
