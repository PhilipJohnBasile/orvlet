// A real local model for acceptance runs: the installed Orvlet Engine binary (or
// ORVLET_LOCAL_ENGINE_BINARY) serves one MLX model folder that is already on disk, read only, on
// 127.0.0.1. Its API needs the per-run bearer token, so a loopback proxy adds that token and lets a
// keyless "local OpenAI-compatible" provider in a disposable profile reach it. Nothing is downloaded,
// no real credential is used, and the model files are never written.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { once } from "node:events";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import { join } from "node:path";

/** The model id the disposable profile uses; the proxy maps it to the engine's own id. */
export const MODEL_ALIAS = "local-acceptance-model";
export const INSTALLED_ENGINE = "/Applications/Orvlet.app/Contents/Resources/orvlet-engine/orvlet-engine";

export interface LocalEngineEndpoint {
  baseUrl: string;
  modelId: string;
  engineModelId: string;
  engineSha256: string;
  /** Request metadata; `markers` lists which of the caller's marker strings the body contained. */
  requests: Array<{ at: number; path: string; stream: boolean; tools: number; status?: number; markers: string[] }>;
  close(): Promise<void>;
}

export async function startLocalEngineEndpoint(options: {
  binary?: string; modelFolder: string; stateDirectory: string; contextTokens?: number; markers?: readonly string[];
}): Promise<LocalEngineEndpoint> {
  const binary = options.binary ?? process.env.ORVLET_LOCAL_ENGINE_BINARY ?? INSTALLED_ENGINE;
  const { readFile } = await import("node:fs/promises");
  const engineSha256 = createHash("sha256").update(await readFile(binary)).digest("hex");
  const token = randomBytes(32).toString("hex");
  const pending = new Map<string, { resolve: (value: unknown) => void; reject: (error: Error) => void; timer: NodeJS.Timeout }>();
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "pipe"] });
  let tail = "";
  let stderr = "";
  let enginePort = 0;
  let readyDone!: () => void;
  let readyFail!: (error: Error) => void;
  const ready = new Promise<void>((resolve, reject) => { readyDone = resolve; readyFail = reject; });
  const readyTimer = setTimeout(() => readyFail(new Error("Engine readiness timeout")), 60_000);
  child.stdout.on("data", (chunk: Buffer) => {
    tail += chunk.toString("utf8");
    for (;;) {
      const at = tail.indexOf("\n");
      if (at < 0) break;
      const line = tail.slice(0, at);
      tail = tail.slice(at + 1);
      if (!line) continue;
      const message = JSON.parse(line) as { type?: string; port?: number; id?: string; ok?: boolean; result?: unknown; error?: { message?: string } };
      if (message.type === "ready") { enginePort = message.port!; clearTimeout(readyTimer); readyDone(); }
      if (message.type === "response" && message.id) {
        const item = pending.get(message.id);
        if (!item) continue;
        pending.delete(message.id);
        clearTimeout(item.timer);
        if (message.ok) item.resolve(message.result); else item.reject(new Error(message.error?.message ?? "Engine command failed"));
      }
    }
  });
  child.stderr.on("data", (chunk: Buffer) => { stderr = `${stderr}${chunk.toString("utf8")}`.slice(-8_000); });
  child.once("exit", () => { clearTimeout(readyTimer); readyFail(new Error(`Engine exited: ${stderr.slice(-500)}`)); });
  const command = (method: string, params: Record<string, unknown> = {}) => new Promise<unknown>((resolve, reject) => {
    const id = randomUUID();
    const timer = setTimeout(() => { pending.delete(id); reject(new Error(`${method} timed out`)); }, 300_000);
    pending.set(id, { resolve, reject, timer });
    child.stdin.write(`${JSON.stringify({ type: "request", id, method, params })}\n`);
  });
  child.stdin.write(`${JSON.stringify({ type: "hello", protocol: 1, token, options: { home: "/nonexistent",
    stateDirectory: options.stateDirectory, idleUnloadSeconds: 0, promptReuse: true,
    libraryFolders: [{ id: "acceptance", path: options.modelFolder }] } })}\n`);
  await ready;
  const models = await command("listModels", { refresh: true }) as Array<{ id: string; format?: string; kind?: string }>;
  const model = models.find((item) => item.format === "mlx" && item.kind === "chat");
  assert.ok(model, `No MLX chat model in ${options.modelFolder}: ${JSON.stringify(models).slice(0, 400)}`);
  await command("load", { model: model.id, contextTokens: options.contextTokens ?? 16_384 });

  const requests: LocalEngineEndpoint["requests"] = [];
  const proxy = createServer((incoming: IncomingMessage, outgoing: ServerResponse) => {
    assert.equal(incoming.socket.remoteAddress, "127.0.0.1");
    const chunks: Buffer[] = [];
    incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
    incoming.on("end", () => {
      let body = Buffer.concat(chunks);
      let parsed: { stream?: boolean; tools?: unknown[]; model?: string } = {};
      try { parsed = body.length ? JSON.parse(body.toString("utf8")) : {}; } catch { /* forwarded unchanged */ }
      // The profile names the model by a stable alias; only the model field is rewritten.
      if (parsed.model === MODEL_ALIAS) body = Buffer.from(JSON.stringify({ ...parsed, model: model.id }));
      const record: LocalEngineEndpoint["requests"][number] = { at: Date.now(), path: String(incoming.url),
        stream: Boolean(parsed.stream), tools: Array.isArray(parsed.tools) ? parsed.tools.length : 0,
        markers: (options.markers ?? []).filter((marker) => body.includes(marker)) };
      requests.push(record);
      const upstream = httpRequest({ host: "127.0.0.1", port: enginePort, path: incoming.url, method: incoming.method,
        headers: { ...incoming.headers, host: `127.0.0.1:${enginePort}`, authorization: `Bearer ${token}`, "content-length": String(body.length) } },
      (response) => {
        record.status = response.statusCode;
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        response.pipe(outgoing);
      });
      upstream.on("error", (error) => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(`Engine proxy: ${error.message}`); });
      outgoing.on("close", () => { if (!outgoing.writableFinished) upstream.destroy(); });
      upstream.end(body);
    });
  });
  proxy.listen(0, "127.0.0.1");
  await once(proxy, "listening");
  const proxyPort = (proxy.address() as { port: number }).port;
  return {
    baseUrl: `http://127.0.0.1:${proxyPort}/v1`,
    modelId: MODEL_ALIAS,
    engineModelId: model.id,
    engineSha256,
    requests,
    async close() {
      proxy.closeAllConnections();
      await new Promise<void>((done) => proxy.close(() => done()));
      if (child.exitCode === null && child.signalCode === null) {
        const exited = once(child, "exit");
        child.stdin.end();
        const kill = setTimeout(() => child.kill("SIGKILL"), 10_000);
        await exited;
        clearTimeout(kill);
      }
    },
  };
}

export const localModelFolder = (name: string) =>
  join(process.env.HOME ?? "", ".cache/huggingface/hub", `models--mlx-community--${name}`, "snapshots");
