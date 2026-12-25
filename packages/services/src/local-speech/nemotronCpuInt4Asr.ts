// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opt-in CPU-only symmetric group-32 int4 Nemotron-3.5-ASR-Streaming-0.6B backend (AX-12b,
// arXiv:2604.14493, specs/omni-speech-and-streaming-asr.md). Frees 100% of Apple Silicon GPU/MPS
// for concurrent LLM serving while maintaining strict offline isolation and reprocessedBytes === 0.
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile, stat } from "node:fs/promises";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { halfToNumber, numberToHalf } from "@orvlet/shared/weight-space";
import { createServiceLogger } from "../logger/serviceLogger.js";
import {
  createStreamingEdgeAsrSession,
  discoverStreamingEdgeAsrModels,
  validateStreamingChunkLatencyMs,
  type DiscoveredStreamingEdgeAsrCheckpoint,
  type StreamingAsrEngineAdapter,
  type StreamingAsrEvent,
  type StreamingEdgeAsrDiscoveryConfig,
  type StreamingEdgeAsrSession,
  type StreamingEdgeAsrTelemetry,
} from "./streamingEdgeAsr.js";

const log = createServiceLogger("nemotron-cpu-int4-asr");
const PROXY_KEYS = ["HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "http_proxy", "https_proxy", "all_proxy", "no_proxy"] as const;
const SYSTEM_PYTHON_FALLBACKS = ["/opt/homebrew/bin/python3", "/usr/local/bin/python3", "/usr/bin/python3", "/opt/anaconda3/bin/python3"] as const;
const WORKER_SCRIPT_NAME = "orvlet_nemotron_cpu_int4_asr.py";
const NEMOTRON_MODEL_ID = "nemotron-3.5-asr-streaming-0.6b" as const;
const DEFAULT_INIT_TIMEOUT_MS = 120_000;
const DEFAULT_STEP_TIMEOUT_MS = 60_000;

export type NemotronDevicePolicy = "cpu-int4";

export interface SymmetricInt4Group32Packed {
  readonly scheme: "symmetric-int4";
  readonly groupSize: 32;
  readonly origShape: readonly [number, number];
  readonly paddedCols: number;
  readonly packedNibbles: Uint8Array;
  readonly scalesFp16: Uint16Array;
  readonly fp16Bytes: number;
  readonly packedBytes: number;
  readonly compressionRatio: number;
}

export interface CpuInt4QuantizationTelemetry {
  readonly scheme: "symmetric-int4";
  readonly groupSize: number;
  readonly quantizedLayers: number;
  readonly fp16LinearBytes: number;
  readonly packedLinearBytes: number;
  readonly compressionRatio: number;
}

export interface NemotronCpuInt4Telemetry {
  readonly devicePolicy: NemotronDevicePolicy;
  readonly device: "cpu-int4";
  readonly gpuMemoryBytes: 0;
  readonly peakRssBytes: number;
  readonly quantization?: CpuInt4QuantizationTelemetry;
  readonly streaming: StreamingEdgeAsrTelemetry;
}

export interface NemotronCpuInt4WorkerRuntime {
  readonly pythonPath: string;
  readonly workerScriptPath: string;
  readonly offlineEnv: NodeJS.ProcessEnv;
}

export interface CpuInt4WorkerCacheState {
  readonly device: "cpu-int4";
  readonly gpuMemoryBytes: 0;
  readonly quantization?: CpuInt4QuantizationTelemetry;
  peakRssBytes: number;
  readonly send: <T extends Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal) => Promise<T>;
  readonly close: () => Promise<void>;
}

/** Packs a 2-D float weight tensor into symmetric group-32 int4 nibbles + FP16 group scales. */
export function packSymmetricInt4Group32(weights: Float32Array | readonly number[], rows: number, cols: number): SymmetricInt4Group32Packed {
  const groupSize = 32 as const;
  if (!Number.isInteger(rows) || !Number.isInteger(cols) || rows < 1 || cols < 1 || weights.length !== rows * cols) {
    throw new Error("Invalid weight matrix dimensions for symmetric group-32 int4 packing.");
  }
  const groupsPerRow = Math.ceil(cols / groupSize);
  const paddedCols = groupsPerRow * groupSize;
  const totalGroups = rows * groupsPerRow;
  const packedNibbles = new Uint8Array(totalGroups * 16);
  const scalesFp16 = new Uint16Array(totalGroups);

  for (let r = 0; r < rows; r += 1) {
    for (let g = 0; g < groupsPerRow; g += 1) {
      const groupIdx = r * groupsPerRow + g;
      const colStart = g * groupSize;
      let maxAbs = 0;
      for (let i = 0; i < groupSize; i += 1) {
        const c = colStart + i;
        const val = c < cols ? Math.abs(weights[r * cols + c]!) : 0;
        if (val > maxAbs) maxAbs = val;
      }
      const scaleBits = numberToHalf(maxAbs > 0 ? maxAbs / 7 : 1);
      scalesFp16[groupIdx] = scaleBits;
      const scale = halfToNumber(scaleBits) || 1;
      const packBase = groupIdx * 16;
      for (let p = 0; p < 16; p += 1) {
        const c0 = colStart + p * 2;
        const c1 = c0 + 1;
        const q0 = Math.max(-7, Math.min(7, Math.round((c0 < cols ? weights[r * cols + c0]! : 0) / scale))) + 8;
        const q1 = Math.max(-7, Math.min(7, Math.round((c1 < cols ? weights[r * cols + c1]! : 0) / scale))) + 8;
        packedNibbles[packBase + p] = (q0 & 0x0f) | ((q1 & 0x0f) << 4);
      }
    }
  }
  const fp16Bytes = rows * cols * 2;
  const packedBytes = packedNibbles.byteLength + scalesFp16.byteLength;
  return { scheme: "symmetric-int4", groupSize, origShape: [rows, cols], paddedCols, packedNibbles, scalesFp16, fp16Bytes, packedBytes, compressionRatio: fp16Bytes / packedBytes };
}

/** Dequantizes symmetric group-32 int4 packed nibbles + FP16 scales back to Float32Array. */
export function dequantizeSymmetricInt4Group32(packed: SymmetricInt4Group32Packed): Float32Array {
  const [rows, cols] = packed.origShape;
  const groupsPerRow = packed.paddedCols / 32;
  const out = new Float32Array(rows * cols);
  for (let r = 0; r < rows; r += 1) {
    for (let g = 0; g < groupsPerRow; g += 1) {
      const groupIdx = r * groupsPerRow + g;
      const scale = halfToNumber(packed.scalesFp16[groupIdx]!);
      const packBase = groupIdx * 16;
      const colStart = g * 32;
      for (let p = 0; p < 16; p += 1) {
        const byte = packed.packedNibbles[packBase + p]!;
        const c0 = colStart + p * 2;
        const c1 = c0 + 1;
        if (c0 < cols) out[r * cols + c0] = ((byte & 0x0f) - 8) * scale;
        if (c1 < cols) out[r * cols + c1] = (((byte >> 4) & 0x0f) - 8) * scale;
      }
    }
  }
  return out;
}

/** Builds strictly offline CPU-only environment forcing CUDA_VISIBLE_DEVICES="" and disabling MPS/proxies. */
export function buildCpuInt4OfflineEnv(baseEnv: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv {
  const { NODE_OPTIONS: _nodeOptions, ...rest } = baseEnv;
  const env: NodeJS.ProcessEnv = {
    ...rest,
    CUDA_VISIBLE_DEVICES: "",
    PYTORCH_ENABLE_MPS_FALLBACK: "0",
    ORVLET_DISABLE_MPS: "1",
    HF_HUB_OFFLINE: "1",
    TRANSFORMERS_OFFLINE: "1",
    HF_HUB_DISABLE_TELEMETRY: "1",
    PYTHONUNBUFFERED: "1",
  };
  for (const key of PROXY_KEYS) delete env[key];
  return env;
}

async function isExecutableFile(path: string | undefined): Promise<boolean> {
  if (!path || !isAbsolute(path)) return false;
  try {
    if (!(await stat(path)).isFile()) return false;
    await access(path, constants.X_OK);
    return true;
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

export async function resolveNemotronCpuInt4Runtime(options: {
  readonly dataRoot: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly pythonPath?: string;
  readonly workerScriptPath?: string;
}): Promise<NemotronCpuInt4WorkerRuntime | null> {
  const env = options.env ?? process.env;
  const pythonCandidates = [options.pythonPath?.trim(), env.ORVLET_STREAMING_ASR_PYTHON?.trim(), env.ORVLET_AUDIO_PYTHON?.trim(), await readAddonPython(options.dataRoot), env.ORVLET_TRAIN_PYTHON?.trim(), ...SYSTEM_PYTHON_FALLBACKS];
  let pythonPath: string | undefined;
  for (const candidate of pythonCandidates) {
    if (await isExecutableFile(candidate)) { pythonPath = candidate; break; }
  }
  if (!pythonPath) return null;
  const workerScriptPath = options.workerScriptPath?.trim() || resolve(dirname(fileURLToPath(import.meta.url)), WORKER_SCRIPT_NAME);
  try {
    if (!(await stat(workerScriptPath)).isFile()) return null;
  } catch {
    return null;
  }
  return { pythonPath, workerScriptPath, offlineEnv: buildCpuInt4OfflineEnv(env) };
}

function killWorkerGroup(child: ChildProcessWithoutNullStreams, sig: NodeJS.Signals): void {
  try { if (child.pid && process.platform !== "win32") process.kill(-child.pid, sig); else child.kill(sig); } catch { /* exited */ }
}

function spawnCpuInt4Transport(runtime: NemotronCpuInt4WorkerRuntime) {
  const child = spawn(runtime.pythonPath, ["-I", runtime.workerScriptPath], { env: runtime.offlineEnv, stdio: ["pipe", "pipe", "pipe"], shell: false, detached: process.platform !== "win32" });
  let nextId = 1;
  let stdoutBuffer = "";
  let stderrTail = "";
  let exited = false;
  let terminatedBySignal = false;
  let closeReason: Error | null = null;
  const pending = new Map<number, { resolve: (v: Record<string, unknown>) => void; reject: (e: Error) => void; cleanup: () => void }>();

  const forceKillGroup = () => { terminatedBySignal = true; killWorkerGroup(child, "SIGTERM"); setTimeout(() => { if (!exited) killWorkerGroup(child, "SIGKILL"); }, 300).unref(); };
  const failAll = (err: Error) => {
    closeReason = closeReason ?? err;
    for (const [id, entry] of pending) { pending.delete(id); entry.cleanup(); entry.reject(err); }
  };
  child.stderr.on("data", (chunk: Buffer) => { stderrTail = (stderrTail + chunk.toString("utf8")).slice(-4_096); });
  child.stdout.on("data", (chunk: Buffer) => {
    stdoutBuffer += chunk.toString("utf8");
    for (let nl = stdoutBuffer.indexOf("\n"); nl >= 0; nl = stdoutBuffer.indexOf("\n")) {
      const line = stdoutBuffer.slice(0, nl).trim();
      stdoutBuffer = stdoutBuffer.slice(nl + 1);
      if (!line.startsWith("{")) continue;
      let parsed: Record<string, unknown>;
      try { parsed = JSON.parse(line) as Record<string, unknown>; } catch { continue; }
      const id = typeof parsed.id === "number" ? parsed.id : undefined;
      const entry = id !== undefined ? pending.get(id) : undefined;
      if (!entry || id === undefined) continue;
      pending.delete(id);
      entry.cleanup();
      if (parsed.ok === true) entry.resolve(parsed);
      else entry.reject(new Error(typeof parsed.error === "string" ? parsed.error : "CPU int4 ASR worker request failed."));
    }
  });
  child.on("error", (err) => { exited = true; failAll(err); });
  child.on("close", (code, sig) => { exited = true; const d = stderrTail.trim(); failAll(new Error(`CPU int4 ASR worker exited (code=${String(code)}, signal=${String(sig)})${d ? `: ${d}` : ""}`)); });

  const send = <T extends Record<string, unknown>>(payload: Record<string, unknown>, timeoutMs: number, signal?: AbortSignal): Promise<T> => {
    if (exited || closeReason) return Promise.reject(closeReason ?? new Error("CPU int4 ASR worker is closed."));
    if (signal?.aborted) return Promise.reject(new Error("CPU int4 ASR session was cancelled."));
    const id = nextId++;
    return new Promise<T>((resolveReq, rejectReq) => {
      let timer: ReturnType<typeof setTimeout> | null = null;
      const onAbort = () => { pending.delete(id); cleanup(); forceKillGroup(); rejectReq(new Error("CPU int4 ASR session was cancelled.")); };
      const cleanup = () => { if (timer) clearTimeout(timer); signal?.removeEventListener("abort", onAbort); };
      timer = setTimeout(() => { pending.delete(id); cleanup(); forceKillGroup(); rejectReq(new Error(`CPU int4 ASR worker timed out after ${timeoutMs}ms.`)); }, timeoutMs);
      signal?.addEventListener("abort", onAbort, { once: true });
      pending.set(id, { resolve: (v) => resolveReq(v as T), reject: rejectReq, cleanup });
      child.stdin.write(`${JSON.stringify({ ...payload, id })}\n`, (err) => {
        if (err) { const e = pending.get(id); if (e) { pending.delete(id); e.cleanup(); e.reject(err); } }
      });
    });
  };
  const close = async () => {
    if (exited) return;
    if (!terminatedBySignal) await send({ op: "dispose" }, 3_000).catch(() => undefined);
    try { child.stdin.end(); } catch { /* ignore */ }
    if (!exited) {
      killWorkerGroup(child, "SIGTERM");
      await new Promise<void>((done) => {
        const kt = setTimeout(() => { if (!exited) killWorkerGroup(child, "SIGKILL"); done(); }, 1_000);
        child.once("close", () => { clearTimeout(kt); done(); });
      });
    }
  };
  return { send, close };
}

export function createNemotronCpuInt4WorkerEngine(runtime: NemotronCpuInt4WorkerRuntime): StreamingAsrEngineAdapter<CpuInt4WorkerCacheState> {
  return {
    async init(input) {
      const transport = spawnCpuInt4Transport(runtime);
      try {
        const resp = await transport.send<{ device?: unknown; gpuMemoryBytes?: unknown; peakRssBytes?: unknown; quantization?: CpuInt4QuantizationTelemetry }>(
          { op: "init", devicePolicy: "cpu-int4", modelId: input.modelId, modelDir: input.modelDir, chunkLatencyMs: input.chunkLatencyMs, sampleRate: input.sampleRate, ...(input.language ? { language: input.language } : {}) },
          DEFAULT_INIT_TIMEOUT_MS,
        );
        if (resp.device !== "cpu-int4" || resp.gpuMemoryBytes !== 0) {
          throw new Error(`CPU int4 ASR worker reported non-zero GPU residency (${String(resp.device)}).`);
        }
        return { ...transport, device: "cpu-int4", gpuMemoryBytes: 0, peakRssBytes: typeof resp.peakRssBytes === "number" ? resp.peakRssBytes : 0, ...(resp.quantization ? { quantization: resp.quantization } : {}) };
      } catch (error) {
        await transport.close().catch(() => undefined);
        throw error;
      }
    },
    async step(request, signal) {
      const resp = await request.cacheState.send<{ partialText?: unknown; finalizedText?: unknown; device?: unknown; gpuMemoryBytes?: unknown; peakRssBytes?: unknown; reprocessedBytes?: unknown; processedSamples?: unknown; cacheFramesReused?: unknown }>(
        { op: "step", sequence: request.sequence, startSample: request.startSample, endSample: request.endSample, isFinal: request.isFinal, pcm16Base64: Buffer.from(request.pcm16Chunk.buffer, request.pcm16Chunk.byteOffset, request.pcm16Chunk.byteLength).toString("base64") },
        DEFAULT_STEP_TIMEOUT_MS,
        signal,
      );
      if (resp.device !== undefined && resp.device !== "cpu-int4") throw new Error(`Unexpected device ${String(resp.device)} during CPU int4 step.`);
      if (typeof resp.gpuMemoryBytes === "number" && resp.gpuMemoryBytes !== 0) throw new Error("CPU int4 ASR reported non-zero GPU memory usage.");
      if (typeof resp.peakRssBytes === "number" && Number.isFinite(resp.peakRssBytes)) request.cacheState.peakRssBytes = Math.max(request.cacheState.peakRssBytes, resp.peakRssBytes);
      return {
        nextCacheState: request.cacheState,
        ...(typeof resp.partialText === "string" ? { partialText: resp.partialText } : {}),
        ...(typeof resp.finalizedText === "string" ? { finalizedText: resp.finalizedText } : {}),
        ...(typeof resp.reprocessedBytes === "number" ? { reprocessedBytes: Math.max(0, Math.trunc(resp.reprocessedBytes)) } : {}),
        ...(typeof resp.processedSamples === "number" ? { processedSamples: Math.max(0, Math.trunc(resp.processedSamples)) } : {}),
        ...(typeof resp.cacheFramesReused === "number" ? { cacheFramesReused: Math.max(0, Math.trunc(resp.cacheFramesReused)) } : {}),
      };
    },
    async dispose(state) { await state.close(); },
  };
}

export type CreateNemotronCpuInt4SessionResult =
  | { readonly ok: true; readonly checkpoint: DiscoveredStreamingEdgeAsrCheckpoint; readonly session: StreamingEdgeAsrSession; readonly cpuInt4Telemetry: () => NemotronCpuInt4Telemetry }
  | { readonly ok: false; readonly code: "invalid-device-policy" | "model-missing" | "missing-dependency" | "invalid-chunk-latency" | "cancelled"; readonly message: string; readonly supportedLatenciesMs?: readonly number[] };

/** Opens an opt-in CPU-only symmetric group-32 int4 streaming session for Nemotron-3.5-ASR-Streaming-0.6B. */
export async function createNemotronCpuInt4Session(options: {
  readonly devicePolicy: NemotronDevicePolicy;
  readonly chunkLatencyMs?: number;
  readonly language?: string;
  readonly discovery: StreamingEdgeAsrDiscoveryConfig;
  readonly dataRoot: string;
  readonly engine?: StreamingAsrEngineAdapter<CpuInt4WorkerCacheState> | null;
  readonly pythonPath?: string;
  readonly workerScriptPath?: string;
  readonly onEvent?: (event: StreamingAsrEvent) => void;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}): Promise<CreateNemotronCpuInt4SessionResult> {
  if (options.devicePolicy !== "cpu-int4") {
    return { ok: false, code: "invalid-device-policy", message: `Nemotron CPU int4 backend requires explicit opt-in devicePolicy: "cpu-int4" (got ${String(options.devicePolicy)}).` };
  }
  const latency = validateStreamingChunkLatencyMs(NEMOTRON_MODEL_ID, options.chunkLatencyMs ?? 160);
  if (!latency.ok) return latency;

  const env = options.env ?? process.env;
  const { models } = await discoverStreamingEdgeAsrModels(options.discovery, options.dataRoot, env);
  const checkpoint = models.find((entry) => entry.modelId === NEMOTRON_MODEL_ID);
  if (!checkpoint || !checkpoint.installed || !checkpoint.modelDir) {
    return { ok: false, code: "model-missing", message: "model-missing: place nvidia/nemotron-3.5-asr-streaming-0.6b locally before streaming." };
  }

  let baseEngine: StreamingAsrEngineAdapter<CpuInt4WorkerCacheState> | null = options.engine ?? null;
  if (options.engine === undefined) {
    const runtime = await resolveNemotronCpuInt4Runtime({ dataRoot: options.dataRoot, env, ...(options.pythonPath ? { pythonPath: options.pythonPath } : {}), ...(options.workerScriptPath ? { workerScriptPath: options.workerScriptPath } : {}) });
    if (runtime) baseEngine = createNemotronCpuInt4WorkerEngine(runtime);
  }
  if (!baseEngine) {
    return { ok: false, code: "missing-dependency", message: "missing-dependency: no local CPU int4 Nemotron ASR runtime is configured." };
  }

  let latestState: CpuInt4WorkerCacheState | null = null;
  const wrappedEngine: StreamingAsrEngineAdapter<CpuInt4WorkerCacheState> = {
    async init(initIn) { const state = await baseEngine!.init(initIn); latestState = state; return state; },
    async step(req, sig) { const res = await baseEngine!.step(req, sig); latestState = res.nextCacheState; return res; },
    ...(baseEngine.dispose ? { dispose: (s: CpuInt4WorkerCacheState) => baseEngine!.dispose!(s) } : {}),
  };

  const created = await createStreamingEdgeAsrSession({
    modelId: NEMOTRON_MODEL_ID, chunkLatencyMs: latency.chunkLatencyMs, discovery: options.discovery, dataRoot: options.dataRoot, engine: wrappedEngine, env,
    ...(options.language ? { language: options.language } : {}), ...(options.onEvent ? { onEvent: options.onEvent } : {}),
    ...(options.signal ? { signal: options.signal } : {}), ...(options.nowMs ? { nowMs: options.nowMs } : {}),
  });
  if (!created.ok) return created;

  log.info(`Initialized opt-in CPU-int4 Nemotron ASR session (chunkLatencyMs=${latency.chunkLatencyMs}, gpuMemoryBytes=0)`);
  return {
    ok: true, checkpoint: created.checkpoint, session: created.session,
    cpuInt4Telemetry: () => ({ devicePolicy: "cpu-int4", device: "cpu-int4", gpuMemoryBytes: 0, peakRssBytes: latestState?.peakRssBytes ?? 0, ...(latestState?.quantization ? { quantization: latestState.quantization } : {}), streaming: created.session.telemetry() }),
  };
}
