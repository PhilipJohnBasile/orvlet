// Main's explicit API disclosure. Reads only the already-owned loopback process.
import { randomUUID } from "node:crypto";
import { z } from "zod";
import {
  ORVLET_ENGINE_EXAMPLE_ROUTES,
  orvletEngineExampleBody,
  orvletEngineExampleResultSchema,
  type OrvletEngineExampleRequest,
  orvletEngineApiEpochSchema,
  orvletEngineApiKeySchema,
  orvletEngineApiModelSchema,
  orvletEngineApiSnapshotSchema,
  type OrvletEngineApiSnapshot,
} from "@orvlet/shared/orvlet-engine-api";
import { orvletEngineCacheActionSchema, orvletEngineCacheResultSchema, type OrvletEngineCacheAction, type OrvletEngineCacheResult } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import type { OrvletEngineProcess } from "./orvletEngineProcess.js";

interface Entry { process: OrvletEngineProcess; token: string; generation: number }
const modelList = z.object({ object: z.literal("list"), data: z.array(orvletEngineApiModelSchema).max(10_000) });
const health = z.object({ status: z.literal("ok"), service: z.literal("orvlet-engine"), version: z.string().min(1).max(64) });
const version = z.object({ version: z.string().min(1).max(64) });
const chatResult = z.object({
  choices: z.array(z.object({ message: z.object({ content: z.string().nullish() }).optional() })),
  usage: z.object({ prompt_tokens: z.number().int().nonnegative().optional(), completion_tokens: z.number().int().nonnegative().optional() }).optional(),
});
const MAX_RESPONSE_BYTES = 2 * 1024 * 1024;

async function json(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("The Engine API returned an empty response.");
  const parts: Uint8Array[] = [];
  let size = 0;
  try {
    while (true) {
      const next = await reader.read();
      if (next.done) break;
      size += next.value.byteLength;
      if (size > MAX_RESPONSE_BYTES) throw new Error("The Engine API response exceeded 2 MiB.");
      parts.push(next.value);
    }
    return JSON.parse(Buffer.concat(parts).toString("utf8"));
  } finally { await reader.cancel().catch(() => undefined); }
}

export function createOrvletEngineApiAccess(options: {
  current: () => Entry | null;
  state: () => OrvletEngineSupervisorState;
  replaceToken?: (entry: Entry, token: string) => void;
  /** Test seam; production uses direct loopback fetch, never provider/network transports. */
  fetch?: typeof fetch;
}) {
  const epochs = new WeakMap<Entry, { token: string; id: string }>();
  const rotations = new WeakMap<Entry, Promise<void>>();
  const epoch = (entry: Entry) => {
    const current = epochs.get(entry);
    if (current?.token === entry.token) return current.id;
    const id = randomUUID();
    epochs.set(entry, { token: entry.token, id });
    return id;
  };
  const active = (entry: Entry) => options.current() === entry && options.state().process === "running";

  async function read(entry: Entry, path: string, optional = false) {
    const token = entry.token;
    const response = await (options.fetch ?? fetch)(`http://127.0.0.1:${entry.process.port}${path}`, {
      method: "GET", headers: { Authorization: `Bearer ${token}` }, redirect: "error",
      signal: AbortSignal.timeout(5_000),
    });
    if (!active(entry) || token !== entry.token) { await response.body?.cancel(); throw new Error("The Engine restarted. Refresh the API page."); }
    if (optional && (response.status === 404 || response.status === 405)) {
      await response.body?.cancel(); return undefined;
    }
    if (!response.ok) { await response.body?.cancel(); throw new Error(`The Engine API status request failed (${response.status}).`); }
    const value = await json(response);
    if (!active(entry) || token !== entry.token) throw new Error("The Engine restarted or changed keys. Refresh the API page.");
    return value;
  }

  async function apiSnapshot(): Promise<OrvletEngineApiSnapshot> {
    const rotating = options.current();
    if (rotating) await rotations.get(rotating);
    const entry = options.current(), state = options.state();
    if (!entry || state.process !== "running") return orvletEngineApiSnapshotSchema.parse({
      process: state.process === "running" ? "stopped" : state.process,
      generation: state.generation, ...(state.detail ? { detail: state.detail } : {}),
    });
    const snapshotEpoch = epoch(entry);
    const [listed, healthReply, versionReply] = await Promise.all([
      read(entry, "/v1/models"), read(entry, "/health", true), read(entry, "/api/version", true),
    ]);
    const models = modelList.parse(listed).data;
    if (healthReply !== undefined) health.parse(healthReply);
    if (versionReply !== undefined) version.parse(versionReply);
    if (!active(entry) || epoch(entry) !== snapshotEpoch) throw new Error("The Engine restarted or changed keys. Refresh the API page.");
    return orvletEngineApiSnapshotSchema.parse({
      process: "running", epoch: snapshotEpoch, generation: entry.generation,
      origin: `http://127.0.0.1:${entry.process.port}`, version: entry.process.version,
      protocols: ["openai", ...(entry.process.capabilities.includes("anthropic-messages") ? ["anthropic"] : []), ...(versionReply !== undefined ? ["ollama"] : [])],
      health: healthReply !== undefined, capabilities: [...entry.process.capabilities], models,
    });
  }

  return {
    apiSnapshot,
    async apiExample(expectedEpoch: string, request: OrvletEngineExampleRequest) {
      const entry = options.current();
      if (!entry || !active(entry) || epoch(entry) !== expectedEpoch || rotations.has(entry)) {
        throw new Error("The Engine changed. Refresh the API page.");
      }
      const started = performance.now();
      const path = ORVLET_ENGINE_EXAMPLE_ROUTES[request.operation];
      const response = await (options.fetch ?? fetch)(`http://127.0.0.1:${entry.process.port}${path}`, {
        method: "POST", redirect: "error", signal: AbortSignal.timeout(120_000),
        headers: { Authorization: `Bearer ${entry.token}`, "Content-Type": "application/json" },
        body: JSON.stringify(orvletEngineExampleBody(request)),
      });
      if (!response.ok) {
        await response.body?.cancel();
        throw new Error(`The Engine request failed (HTTP ${response.status}).`);
      }
      const payload = await json(response);
      if (!active(entry)) throw new Error("The Engine changed during the request.");
      const chat = chatResult.safeParse(payload);
      return orvletEngineExampleResultSchema.parse({
        totalMs: Math.round(performance.now() - started),
        responseText: (request.operation === "chat" && chat.success
          ? chat.data.choices[0]?.message?.content ?? "(empty response)" : JSON.stringify(payload, null, 2)).slice(0, 32_768),
        promptTokens: chat.success ? chat.data.usage?.prompt_tokens : undefined,
        completionTokens: chat.success ? chat.data.usage?.completion_tokens : undefined,
      });
    },
    async cacheAction(input: OrvletEngineCacheAction): Promise<OrvletEngineCacheResult> {
      const request = orvletEngineCacheActionSchema.parse(input);
      const entry = options.current();
      if (!entry || !active(entry) || entry.generation !== request.generation) {
        throw new Error("The Engine changed. Refresh the Monitor before managing its cache.");
      }
      const { action } = request;
      const root = "/orvlet/cache";
      const suffix = { saveSlot: "save", restoreSlot: "restore", eraseSlot: "erase" } as const;
      const path = "name" in request ? `${root}/slots/${request.name}/${suffix[request.action]}`
        : `${root}/${action === "listSlots" ? "slots" : action}`;
      const method = action === "listSlots" || action === "graphs" ? "GET" : "POST";
      const expected = {
        listSlots: "list", graphs: "orvlet.compiled_graph_cache", wipe: "orvlet.cache_wipe",
        saveSlot: "orvlet.cache_slot", restoreSlot: "orvlet.cache_slot_restore", eraseSlot: "orvlet.cache_slot_erase",
      }[action];
      const response = await (options.fetch ?? fetch)(`http://127.0.0.1:${entry.process.port}${path}`, {
        method, headers: { Authorization: `Bearer ${entry.token}` }, redirect: "error",
        signal: AbortSignal.timeout(90_000),
      });
      // A wipe can return a partial receipt with HTTP 500. Preserve its measured coverage.
      if (!response.ok && !(action === "wipe" && response.status === 500)) {
        await response.body?.cancel();
        throw new Error(`The Engine cache action failed (HTTP ${response.status}).`);
      }
      const value = orvletEngineCacheResultSchema.parse(await json(response));
      if (!active(entry) || value.object !== expected) {
        throw new Error("The Engine cache response is no longer current or did not match the action.");
      }
      return value;
    },
    async rotateAccessToken(expectedEpoch: string) {
      const entry = options.current();
      const replace = options.replaceToken;
      if (!entry || !replace || !active(entry) || epoch(entry) !== expectedEpoch || rotations.has(entry)) {
        throw new Error("The Engine API key is no longer current. Refresh the API page.");
      }
      const rotation = (async () => {
        let result: unknown;
        try { result = await entry.process.request("rotateAccessToken", undefined, { timeoutMs: 10_000 }); }
        catch { throw new Error("The Engine did not confirm rotation. Restart the Engine to obtain a current key."); }
        const token = orvletEngineApiKeySchema.safeParse({ epoch: expectedEpoch, token: (result as { token?: unknown } | undefined)?.token });
        if (!active(entry)) throw new Error("The Engine restarted during key rotation.");
        if (!token.success) throw new Error("The Engine did not return a valid new key. Restart the Engine to obtain a current key.");
        replace(entry, token.data.token);
      })();
      rotations.set(entry, rotation);
      try { await rotation; } finally { rotations.delete(entry); }
      return apiSnapshot();
    },
    async apiKey(expectedEpoch: string) {
      const requested = orvletEngineApiEpochSchema.parse(expectedEpoch);
      const entry = options.current();
      if (!entry || !active(entry) || epoch(entry) !== requested || rotations.has(entry))
        throw new Error("The Engine API key is no longer current. Refresh the API page.");
      return orvletEngineApiKeySchema.parse({ epoch: requested, token: entry.token });
    },
  };
}
