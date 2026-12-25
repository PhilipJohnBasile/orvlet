/** Loopback WebSocket RPC/channel control of the owned foreground child; zero external SDK dependency. */
import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { lstat, readFile, realpath, symlink } from "node:fs/promises";
import { join } from "node:path";
import { WebSocket, type RawData } from "ws";
import { z } from "zod";
import type { ManagedEngineBuild } from "@orvlet/shared/managed-engine-installs";
import type { OwnedProcess } from "./managedEngineProcess.js";
import { llmsterPrivateReads } from "./managedLlmsterRecipe.js";
import { ownedDirectory, regularFileIfPresent } from "./managedOllamaPaths.js";

const infoSchema = z.object({ pid: z.number().int().positive(), port: z.number().int().min(1).max(65535) });
const authResultSchema = z.discriminatedUnion("success", [z.object({ success: z.literal(true) }), z.object({ success: z.literal(false), error: z.string() })]);
const downloadedModelsSchema = z.array(z.object({ type: z.string().optional(), path: z.string(), format: z.string(), modelKey: z.string() }));
const modelSummarySchema = z.object({ path: z.string(), identifier: z.string() });
const loadedModelInfoSchema = modelSummarySchema.extend({ instanceReference: z.string() });

export interface LoopbackLlmsterDownloadedModel { type?: string; path: string; format: string; modelKey: string; }
export interface LoopbackLlmsterLoadedModel { getModelInfo(): Promise<{ path: string; identifier: string }>; }
export interface LoopbackLlmsterClient {
  system: {
    listDownloadedModels(domain?: "llm" | "embedding"): Promise<LoopbackLlmsterDownloadedModel[]>;
    startHttpServer(opts: { port: number; cors: boolean }): Promise<void>;
  };
  llm: { load(modelKey: string, opts: { identifier: string; signal?: AbortSignal; config?: { contextLength?: number } }): Promise<LoopbackLlmsterLoadedModel>; };
  [Symbol.asyncDispose](): Promise<void>;
}

function extractLmsError(error: unknown, fallback: string): string {
  if (typeof error === "string" && error.trim()) return error;
  if (error && typeof error === "object") {
    const r = error as { title?: unknown; cause?: unknown; rootCause?: unknown; message?: unknown };
    const parts = [r.title, r.cause, r.rootCause, r.message].filter((p): p is string => typeof p === "string" && p.trim().length > 0);
    if (parts.length > 0) return parts.join(": ");
  }
  return fallback;
}

function rawDataToUtf8(raw: RawData): string {
  if (typeof raw === "string") return raw;
  if (Array.isArray(raw)) return Buffer.concat(raw).toString("utf8");
  return Buffer.isBuffer(raw) ? raw.toString("utf8") : Buffer.from(raw).toString("utf8");
}

function assertLoopbackWsOrigin(baseUrl: string): string {
  const parsed = new URL(baseUrl);
  if (parsed.protocol !== "ws:" || parsed.hostname !== "127.0.0.1" || !parsed.port || parsed.username || parsed.password || (parsed.pathname !== "" && parsed.pathname !== "/")) {
    throw new Error(`Refusing non-loopback llmster baseUrl: ${baseUrl}`);
  }
  return `ws://127.0.0.1:${parsed.port}`;
}

function createLoopbackWsPort(origin: string, namespace: "system" | "llm", clientIdentifier: string, clientPasskey: string) {
  let ws: WebSocket | null = null;
  let authenticated = false;
  let disposed = false;
  let nextId = 0;
  const outgoingQueue: string[] = [];
  const ongoingRpcs = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  const openChannels = new Map<number, { onMessage: (msg: unknown) => void; onClose: () => void; onError: (error: Error) => void }>();

  const failAll = (error: Error) => {
    for (const rpc of ongoingRpcs.values()) rpc.reject(error);
    ongoingRpcs.clear();
    for (const channel of openChannels.values()) channel.onError(error);
    openChannels.clear();
    outgoingQueue.length = 0;
  };

  const ensureSocket = () => {
    if (disposed) throw new Error("Loopback llmster transport has been disposed.");
    if (ws) return;
    const socket = new WebSocket(`${origin}/${namespace}`);
    ws = socket;
    socket.on("open", () => { if (!disposed && ws === socket) socket.send(JSON.stringify({ authVersion: 1, clientIdentifier, clientPasskey })); });
    socket.on("message", (raw: RawData) => {
      if (disposed || ws !== socket) return;
      let msg: Record<string, unknown>;
      try { msg = JSON.parse(rawDataToUtf8(raw)) as Record<string, unknown>; } catch { return; }
      if (!authenticated) {
        try {
          const auth = authResultSchema.parse(msg);
          if (!auth.success) throw new Error(`Failed to authenticate: ${auth.error}`);
          authenticated = true;
          for (const queued of outgoingQueue) socket.send(queued);
          outgoingQueue.length = 0;
        } catch (error) {
          failAll(error instanceof Error ? error : new Error(String(error)));
          try { socket.close(); } catch { /* ignore */ }
        }
        return;
      }
      if (msg.type === "rpcResult" && typeof msg.callId === "number") {
        const rpc = ongoingRpcs.get(msg.callId); if (!rpc) return; ongoingRpcs.delete(msg.callId); rpc.resolve(msg.result);
      } else if (msg.type === "rpcError" && typeof msg.callId === "number") {
        const rpc = ongoingRpcs.get(msg.callId); if (!rpc) return; ongoingRpcs.delete(msg.callId); rpc.reject(new Error(extractLmsError(msg.error, "RPC Error")));
      } else if (msg.type === "channelSend" && typeof msg.channelId === "number") {
        openChannels.get(msg.channelId)?.onMessage(msg.message);
      } else if (msg.type === "channelClose" && typeof msg.channelId === "number") {
        const channel = openChannels.get(msg.channelId); if (!channel) return; openChannels.delete(msg.channelId); channel.onClose();
      } else if (msg.type === "channelError" && typeof msg.channelId === "number") {
        const channel = openChannels.get(msg.channelId); if (!channel) return; openChannels.delete(msg.channelId); channel.onError(new Error(extractLmsError(msg.error, "Channel Error")));
      }
    });
    socket.on("error", (error) => { if (ws === socket) { ws = null; authenticated = false; failAll(error instanceof Error ? error : new Error(String(error))); } });
    socket.on("close", () => { if (ws === socket) { ws = null; authenticated = false; failAll(new Error("WebSocket connection closed")); } });
  };

  const send = (payload: Record<string, unknown>) => {
    ensureSocket();
    const serialized = JSON.stringify(payload);
    if (authenticated && ws?.readyState === WebSocket.OPEN) ws.send(serialized);
    else outgoingQueue.push(serialized);
  };

  return {
    callRpc(endpoint: string, parameter?: unknown): Promise<unknown> {
      return new Promise((resolve, reject) => {
        if (disposed) return reject(new Error("Loopback llmster transport has been disposed."));
        const callId = nextId++;
        ongoingRpcs.set(callId, { resolve, reject });
        try { send({ type: "rpcCall", endpoint, callId, ...(parameter !== undefined ? { parameter } : {}) }); }
        catch (error) { ongoingRpcs.delete(callId); reject(error instanceof Error ? error : new Error(String(error))); }
      });
    },
    createChannel(endpoint: string, creationParameter: unknown, handlers: { onMessage: (msg: unknown) => void; onClose: () => void; onError: (error: Error) => void }) {
      const channelId = nextId++;
      openChannels.set(channelId, handlers);
      try { send({ type: "channelCreate", endpoint, channelId, creationParameter }); }
      catch (error) { openChannels.delete(channelId); throw error; }
      return {
        send(message: unknown) { if (!disposed) send({ type: "channelSend", channelId, message }); },
        closeLocal() { openChannels.delete(channelId); },
      };
    },
    async dispose(): Promise<void> {
      if (disposed) return;
      disposed = true;
      const socket = ws;
      ws = null;
      authenticated = false;
      failAll(new Error("WebSocket client transport disposed"));
      if (socket) { try { socket.close(); } catch { /* ignore */ } }
    },
  };
}

/** Lightweight loopback WebSocket RPC/channel client speaking LM Studio's daemon wire protocol. */
export function createLoopbackLlmsterClient(baseUrl: string): LoopbackLlmsterClient {
  const origin = assertLoopbackWsOrigin(baseUrl);
  const clientIdentifier = randomBytes(18).toString("base64");
  const clientPasskey = randomBytes(18).toString("base64");
  const systemPort = createLoopbackWsPort(origin, "system", clientIdentifier, clientPasskey);
  const llmPort = createLoopbackWsPort(origin, "llm", clientIdentifier, clientPasskey);

  return {
    system: {
      async listDownloadedModels(domain) {
        const models = downloadedModelsSchema.parse(await systemPort.callRpc("listDownloadedModels"));
        return domain === undefined ? models : models.filter((model) => model.type === domain);
      },
      async startHttpServer(opts) {
        await systemPort.callRpc("startHttpServer", { port: opts.port, cors: opts.cors });
      },
    },
    llm: {
      load(modelKey, opts) {
        return new Promise<LoopbackLlmsterLoadedModel>((resolve, reject) => {
          if (opts.signal?.aborted) return reject(opts.signal.reason instanceof Error ? opts.signal.reason : new Error("Model load aborted."));
          let settled = false;
          let channel: ReturnType<typeof llmPort.createChannel> | null = null;
          const cleanup = () => { opts.signal?.removeEventListener("abort", onAbort); };
          const fail = (error: unknown) => {
            if (settled) return;
            settled = true;
            cleanup();
            channel?.closeLocal();
            reject(error instanceof Error ? error : new Error(String(error)));
          };
          const onAbort = () => {
            try { channel?.send({ type: "cancel" }); } catch { /* ignore */ }
            fail(opts.signal?.reason ?? new Error("Model load aborted."));
          };
          const fields: Array<{ key: string; value: unknown }> = [];
          if (opts.config?.contextLength !== undefined) fields.push({ key: "llm.load.contextLength", value: opts.config.contextLength });
          fields.push({ key: "load.gpuSplitConfig", value: { strategy: "evenly", disabledGpus: [], priority: [], customRatio: [] } });
          opts.signal?.addEventListener("abort", onAbort, { once: true });
          try {
            channel = llmPort.createChannel(
              "loadModel",
              { modelKey, identifier: opts.identifier, loadConfigStack: { layers: [{ layerName: "apiOverride", config: { fields } }] } },
              {
                onMessage(message) {
                  if (settled || !message || typeof message !== "object" || (message as { type?: unknown }).type !== "success") return;
                  try {
                    const loadedInfo = loadedModelInfoSchema.parse((message as { info?: unknown }).info);
                    settled = true;
                    cleanup();
                    channel?.closeLocal();
                    resolve({
                      async getModelInfo() {
                        const result = await llmPort.callRpc("getModelInfo", { specifier: { type: "instanceReference", instanceReference: loadedInfo.instanceReference }, throwIfNotFound: false });
                        if (result === undefined || result === null) throw new Error("This model has already been unloaded");
                        return modelSummarySchema.parse(result);
                      },
                    });
                  } catch (error) { fail(error); }
                },
                onClose() { fail(new Error("llmster loadModel channel closed before completion.")); },
                onError: fail,
              },
            );
          } catch (error) { fail(error); }
        });
      },
    },
    async [Symbol.asyncDispose]() { await Promise.all([systemPort.dispose(), llmPort.dispose()]); },
  };
}

const modelKeyFor = (path: string) => `orvlet/${createHash("sha256").update(path).digest("hex")}/model.gguf`;

export async function prepareLlmsterModel(build: ManagedEngineBuild, selected: string): Promise<void> {
  const modelKeyPath = modelKeyFor(selected);
  const home = build.llmsterHome!;
  await ownedDirectory(home);
  await ownedDirectory(join(home, "tmp"));
  await ownedDirectory(join(home, ".lmstudio", "models", "orvlet", createHash("sha256").update(selected).digest("hex")));
  const target = join(home, ".lmstudio", "models", modelKeyPath);
  const previous = await lstat(target).catch((e: NodeJS.ErrnoException) => { if (e.code !== "ENOENT") throw e; });
  if (previous) {
    if (!previous.isSymbolicLink() || await realpath(target) !== await realpath(selected)) throw new Error("The private model reference differs from the selection; data was preserved.");
  } else await symlink(await realpath(selected), target);
  await regularFileIfPresent(join(home, ".lmstudio", ".internal", "http-server.json"));
}

export function llmsterSandboxCommand(build: ManagedEngineBuild, argv: readonly string[], selected: string): string[] {
  const literal = (p: string) => JSON.stringify(p);
  // Retained runtimes may spawn their workers; they cannot download, mutate model weights or code.
  const profile = `(version 1)(allow default)(deny signal)${llmsterPrivateReads([build.installPath, build.llmsterHome!, selected])}(deny network-outbound)(allow network-outbound (remote ip "localhost:*"))(deny network-bind)(allow network-bind (local ip "localhost:*"))(deny file-write*)(allow file-write* (subpath ${literal(build.llmsterHome!)}))(allow file-write* (literal "/dev/null"))(deny file-write* (literal ${literal(selected)}))`;
  return ["/usr/bin/sandbox-exec", "-p", profile, ...argv];
}

/** Also reject wildcard/LAN listeners belonging to the correct PID. */
export async function ownsLlmsterListener(port: number, pid: number | undefined): Promise<boolean> {
  if (!pid || !Number.isInteger(port) || port < 1 || port > 65535) return false;
  return new Promise((resolve) => execFile("/usr/sbin/lsof", ["-nP", `-iTCP:${port}`, "-sTCP:LISTEN", "-Fpn"], { timeout: 1000, maxBuffer: 65536, encoding: "utf8" }, (error, output) => {
    if (error) return resolve(false);
    const rows = output.trim().split("\n");
    const pids = rows.filter((r) => r.startsWith("p")).map((r) => Number(r.slice(1)));
    const names = rows.filter((r) => r.startsWith("n")).map((r) => r.slice(1));
    resolve(pids.length > 0 && pids.every((p) => p === pid) && names.length > 0 && names.every((n) => n === `127.0.0.1:${port}`));
  }));
}

export async function waitForLlmsterReady(options: {
  build: ManagedEngineBuild; modelPath: string; port: number; owned: OwnedProcess;
  fetchImpl: typeof fetch; timeoutMs: number; quitting(): boolean;
  /** Tests supply loopback client doubles; production constructs the real loopback ws client. */
  clientFor?: (baseUrl: string) => LoopbackLlmsterClient;
  ownsListener?: typeof ownsLlmsterListener;
}): Promise<void> {
  const { build, owned } = options;
  const modelKeyPath = modelKeyFor(options.modelPath);
  const deadline = Date.now() + options.timeoutMs;
  const owns = options.ownsListener ?? ownsLlmsterListener;
  const active = () => { if (owned.exit || options.quitting() || Date.now() >= deadline) throw new Error("Owned llmster readiness ended before model/REST identity was established."); };
  const bounded = async <T>(promise: Promise<T>): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try { return await Promise.race([promise, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error("llmster public interface deadline exceeded.")), Math.max(1, deadline - Date.now())); })]); }
    finally { clearTimeout(timer); }
  };
  const assertOwned = async (port: number) => { active(); if (!await owns(port, owned.pid)) throw new Error("llmster listener identity changed; no foreign process was adopted."); active(); };
  let port: number | undefined;
  while (port === undefined) {
    active();
    try {
      const path = join(build.llmsterHome!, ".lmstudio", ".internal", "http-server.json");
      await regularFileIfPresent(path);
      if ((await lstat(path)).size > 8192) throw new Error("Oversized private API information.");
      const info = infoSchema.parse(JSON.parse(await readFile(path, "utf8")));
      if (info.pid === owned.pid && await owns(info.port, owned.pid)) port = info.port;
    } catch { /* Publication may not have happened yet. */ }
    if (port === undefined) await new Promise((resolve) => setTimeout(resolve, 50));
  }
  await assertOwned(port);
  const status = await bounded(options.fetchImpl(`http://127.0.0.1:${port}/lms-status`, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(Math.min(2000, Math.max(1, deadline - Date.now()))) }));
  const daemon = z.object({ package: z.literal("daemon"), version: z.literal(build.daemonVersion!) }).parse(status.ok ? await bounded(status.json()) : null);
  if (!daemon) throw new Error("Unexpected daemon package.");
  await assertOwned(port);
  const client = options.clientFor?.(`ws://127.0.0.1:${port}`) ?? createLoopbackLlmsterClient(`ws://127.0.0.1:${port}`);
  try {
    const target = join(build.llmsterHome!, ".lmstudio", "models", modelKeyPath);
    if (await realpath(target) !== await realpath(options.modelPath)) throw new Error("Selected model reference changed.");
    const downloaded = await bounded(client.system.listDownloadedModels("llm"));
    await assertOwned(port);
    const candidates = downloaded.filter((m) => m.path === modelKeyPath && m.format === "gguf");
    if (candidates.length !== 1) throw new Error("The owned daemon did not discover the exact selected local model reference.");
    const identifier = `orvlet-${createHash("sha256").update(options.modelPath).digest("hex").slice(0, 24)}`;
    await assertOwned(port);
    const model = await bounded(client.llm.load(candidates[0]!.modelKey, { identifier, signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())), config: { contextLength: 4096 } }));
    await assertOwned(port);
    const loaded = await bounded(model.getModelInfo());
    if (loaded.path !== modelKeyPath || loaded.identifier !== identifier) throw new Error("Loaded local model identity differs from the selection.");
    await assertOwned(port);
    await bounded(client.system.startHttpServer({ port: options.port, cors: false }));
    await assertOwned(port); await assertOwned(options.port);
    const response = await bounded(options.fetchImpl(`http://127.0.0.1:${options.port}/v1/models`, { redirect: "error", credentials: "omit", signal: AbortSignal.timeout(Math.max(1, deadline - Date.now())) }));
    const models = z.object({ data: z.array(z.object({ id: z.string() })) }).parse(response.ok ? await bounded(response.json()) : null);
    if (!models.data.some((m) => m.id === identifier)) throw new Error("REST does not expose the exact loaded model instance.");
    await assertOwned(port); await assertOwned(options.port);
    if (await realpath(target) !== await realpath(options.modelPath)) throw new Error("Model reference changed during readiness.");
  } finally { await bounded(client[Symbol.asyncDispose]()); }
}
