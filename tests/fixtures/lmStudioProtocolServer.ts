// A scripted LM Studio server for tests that drive the real `lms` CLI (ledger row 659).
//
// It speaks the parts of LM Studio's local protocol that `lms server status --json` and
// `lms load <key> [--context-length] [--gpu] [--parallel] [--ttl]` use, on 127.0.0.1 only:
// - HTTP `GET /lmstudio-greeting` and `GET /lms-status` (server discovery),
// - HTTP `GET /api/v1/models` (the REST v1 model list Orvlet reads before it runs `lms`),
// - the authenticated WebSocket namespaces (`/system`, `/llm`, ...) with the lmstudio-js
//   message envelope: `rpcCall`/`rpcResult`/`rpcError` and `channelCreate`/`channelSend`/
//   `channelClose`.
// Each `loadModel` channel's creation parameter (model key, TTL and the load config stack) is
// recorded so a test can check what the real CLI asked LM Studio to do. It loads nothing.
import { once } from "node:events";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { WebSocketServer, type WebSocket } from "ws";

export interface FakeLmStudioModel {
  readonly modelKey: string;
  readonly path: string;
  readonly maxContextLength?: number;
}

export interface RecordedLoad {
  readonly namespace: string;
  readonly creationParameter: {
    readonly modelKey: string;
    readonly identifier?: string;
    readonly deviceIdentifier?: string | null;
    readonly ttlMs?: number;
    readonly loadConfigStack: { readonly layers: ReadonlyArray<{ layerName: string; config: { fields: Array<{ key: string; value: unknown }> } }> };
  };
}

export interface FakeLmStudioServer {
  readonly port: number;
  readonly loads: RecordedLoad[];
  readonly rpcCalls: string[];
  readonly authentications: Array<{ namespace: string; clientIdentifier: unknown }>;
  close(): Promise<void>;
}

function json(response: ServerResponse, status: number, body: unknown): void {
  response.writeHead(status, { "content-type": "application/json" });
  response.end(JSON.stringify(body));
}

function modelInfo(model: FakeLmStudioModel) {
  const publisher = model.modelKey.includes("/") ? model.modelKey.split("/")[0]! : "test";
  return {
    type: "llm" as const,
    modelKey: model.modelKey,
    format: "gguf",
    displayName: model.modelKey,
    publisher,
    path: model.path,
    sizeBytes: 1024,
    indexedModelIdentifier: model.path,
    deviceIdentifier: null,
    paramsString: "1B",
    architecture: "qwen3",
    vision: false,
    trainedForToolUse: true,
    maxContextLength: model.maxContextLength ?? 32_768,
  };
}

function fieldValue(load: RecordedLoad["creationParameter"], key: string): unknown {
  for (const layer of load.loadConfigStack.layers) {
    const field = layer.config.fields.find((entry) => entry.key === key);
    if (field) return field.value;
  }
  return undefined;
}

export function loadConfigField(load: RecordedLoad, key: string): unknown {
  return fieldValue(load.creationParameter, key);
}

/** Starts the scripted server on 127.0.0.1:`port` (0 picks a free port). */
export async function startFakeLmStudioServer(options: {
  port: number;
  models: readonly FakeLmStudioModel[];
}): Promise<FakeLmStudioServer> {
  const loads: RecordedLoad[] = [];
  const rpcCalls: string[] = [];
  const authentications: Array<{ namespace: string; clientIdentifier: unknown }> = [];
  const loaded = new Map<string, { model: FakeLmStudioModel; identifier: string; contextLength: number; ttlMs: number | null }>();

  const server: Server = createServer((request: IncomingMessage, response: ServerResponse) => {
    request.resume();
    if (request.method !== "GET") return json(response, 405, { error: "method not allowed" });
    if (request.url === "/lmstudio-greeting") return json(response, 200, { lmstudio: true });
    if (request.url === "/lms-status") return json(response, 200, { package: "orvlet-test-lm-studio", version: "0.0.0-test" });
    if (request.url === "/api/v1/models") {
      return json(response, 200, {
        models: options.models.map((model) => ({
          type: "llm",
          key: model.modelKey,
          display_name: model.modelKey,
          max_context_length: model.maxContextLength ?? 32_768,
          loaded_instances: [...loaded.values()]
            .filter((entry) => entry.model.modelKey === model.modelKey)
            .map((entry) => ({ id: entry.identifier, config: { context_length: entry.contextLength } })),
        })),
      });
    }
    return json(response, 404, { error: "not found" });
  });

  const sockets = new WebSocketServer({ noServer: true });
  server.on("upgrade", (request, socket, head) => {
    sockets.handleUpgrade(request, socket, head, (ws) => serveNamespace(ws, (request.url ?? "/").replace(/^\//u, "")));
  });

  function serveNamespace(ws: WebSocket, namespace: string): void {
    let authenticated = false;
    const send = (message: unknown) => ws.send(JSON.stringify(message));
    ws.on("message", (raw) => {
      let message: Record<string, unknown>;
      try {
        message = JSON.parse(String(raw)) as Record<string, unknown>;
      } catch {
        ws.close();
        return;
      }
      if (!authenticated) {
        authentications.push({ namespace, clientIdentifier: message.clientIdentifier });
        authenticated = message.authVersion === 1 && typeof message.clientIdentifier === "string";
        send(authenticated ? { success: true } : { success: false, error: "Authentication required." });
        return;
      }
      if (message.type === "keepAlive") return send({ type: "keepAliveAck" });
      if (message.type === "rpcCall") {
        const endpoint = String(message.endpoint);
        rpcCalls.push(`${namespace}.${endpoint}`);
        const callId = message.callId;
        const result = rpcResult(namespace, endpoint, message.parameter);
        if (result.ok) send({ type: "rpcResult", callId, result: result.value });
        else send({ type: "rpcError", callId, error: { title: result.error } });
        return;
      }
      if (message.type === "channelCreate" && namespace === "llm" && message.endpoint === "loadModel") {
        const channelId = message.channelId;
        const creationParameter = message.creationParameter as RecordedLoad["creationParameter"];
        loads.push({ namespace, creationParameter });
        const model = options.models.find((entry) => entry.modelKey === creationParameter.modelKey);
        if (!model) {
          send({ type: "channelError", channelId, error: { title: `No model with key ${creationParameter.modelKey}.` } });
          return;
        }
        const contextLength = Number(fieldValue(creationParameter, "llm.load.contextLength") ?? model.maxContextLength ?? 4096);
        const identifier = creationParameter.identifier ?? model.modelKey;
        const ttlMs = creationParameter.ttlMs ?? null;
        loaded.set(identifier, { model, identifier, contextLength, ttlMs });
        send({ type: "channelSend", channelId, message: { type: "resolved", info: modelInfo(model) } });
        send({ type: "channelSend", channelId, message: { type: "progress", progress: 0.5 } });
        send({ type: "channelSend", channelId, message: { type: "progress", progress: 1 } });
        send({ type: "channelSend", channelId, message: { type: "success", info: instanceInfo(identifier) } });
        send({ type: "channelClose", channelId });
        return;
      }
      if (message.type === "channelCreate") {
        rpcCalls.push(`${namespace}.${String(message.endpoint)} (channel)`);
        send({ type: "channelError", channelId: message.channelId, error: { title: "Not offered by the test server." } });
        return;
      }
      if (message.type === "signalSubscribe" || message.type === "writableSignalSubscribe") {
        rpcCalls.push(`${namespace}.${String(message.endpoint)} (signal)`);
        const errorType = message.type === "signalSubscribe" ? "signalError" : "writableSignalError";
        send({ type: errorType, subscribeId: message.subscribeId, error: { title: "Not offered by the test server." } });
      }
    });
  }

  function instanceInfo(identifier: string) {
    const entry = loaded.get(identifier);
    if (!entry) return undefined;
    return {
      ...modelInfo(entry.model),
      identifier: entry.identifier,
      instanceReference: `instance-${entry.identifier}`,
      ttlMs: entry.ttlMs,
      lastUsedTime: null,
      contextLength: entry.contextLength,
    };
  }

  function rpcResult(namespace: string, endpoint: string, parameter: unknown): { ok: true; value: unknown } | { ok: false; error: string } {
    if (namespace === "system" && endpoint === "listDownloadedModels") return { ok: true, value: options.models.map(modelInfo) };
    if (namespace === "system" && endpoint === "version") return { ok: true, value: { version: "0.0.0-test", build: 1 } };
    if (namespace === "embedding" && endpoint === "listLoaded") return { ok: true, value: [] };
    if (namespace === "llm" && endpoint === "listLoaded") {
      return { ok: true, value: [...loaded.keys()].map((identifier) => instanceInfo(identifier)) };
    }
    if (namespace === "llm" && endpoint === "getModelInfo") {
      const specifier = (parameter as { specifier?: { type?: string; instanceReference?: string; query?: { identifier?: string } } })?.specifier;
      const reference = specifier?.type === "instanceReference" ? specifier.instanceReference?.replace(/^instance-/u, "") : specifier?.query?.identifier;
      const info = reference ? instanceInfo(reference) : undefined;
      return info ? { ok: true, value: info } : { ok: false, error: "No such loaded model." };
    }
    return { ok: false, error: `${namespace}.${endpoint} is not offered by the test server.` };
  }

  server.listen(options.port, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as AddressInfo).port;
  return {
    port,
    loads,
    rpcCalls,
    authentications,
    async close() {
      for (const client of sockets.clients) client.terminate();
      sockets.close();
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}
