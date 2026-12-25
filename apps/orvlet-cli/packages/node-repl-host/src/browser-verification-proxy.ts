import { randomBytes } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { createConnection, createServer, type Socket } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BrowserVerificationCollector } from "@orvlet/core/browser-verification";
import type { NodeReplRequestMeta } from "@orvlet/core/repl";
import {
  NODE_REPL_BROWSER_BROKER_SOCKET_ENV as SOCKET_ENV,
  NODE_REPL_BROWSER_BROKER_TOKEN_ENV as TOKEN_ENV,
  nodeReplBrowserBrokerRequestSchema,
  nodeReplBrowserBrokerResponseSchema,
} from "@orvlet/shared/node-repl-browser-broker";

const MAX_BYTES = 32 * 1024 * 1024;

/** The parent isolate owns broker response authority; worker messages never populate this collector. */
export async function createParentBrowserVerificationProxy(input: {
  requestMeta: NodeReplRequestMeta;
  signal: AbortSignal;
}) {
  const upstreamPath = process.env[SOCKET_ENV]?.trim();
  const upstreamToken = process.env[TOKEN_ENV]?.trim();
  const sessionId = typeof input.requestMeta.session_id === "string" ? input.requestMeta.session_id : "";
  const turnId = typeof input.requestMeta.turn_id === "string" ? input.requestMeta.turn_id : "";
  const runtimeScope = input.requestMeta.runtime_scope === "subagent" ? "subagent" : "main";
  const collector = new BrowserVerificationCollector(sessionId, turnId);
  const environment = { ...process.env };
  delete environment[SOCKET_ENV];
  delete environment[TOKEN_ENV];
  if (!upstreamPath || !upstreamToken || !sessionId || !turnId) {
    return { environment, async close() { collector.close(); return collector.metadata(undefined); } };
  }
  const directory = await mkdtemp(join(tmpdir(), "orvlet-bv-"));
  const socketPath = join(directory, "b.sock");
  const proxyToken = randomBytes(32).toString("hex");
  const sockets = new Set<Socket>();
  let closed = false;
  let listenerFailure: Error | undefined;
  const server = createServer((client) => {
    sockets.add(client);
    client.once("close", () => sockets.delete(client));
    client.on("error", () => client.destroy());
    let bytes = "", dispatched = false;
    client.on("data", (chunk) => {
      if (closed || dispatched) return;
      bytes += chunk.toString("utf8");
      if (Buffer.byteLength(bytes) > MAX_BYTES) { client.destroy(); return; }
      const newline = bytes.indexOf("\n");
      if (newline < 0) return;
      dispatched = true;
      const parsed = nodeReplBrowserBrokerRequestSchema.safeParse((() => {
        try { return JSON.parse(bytes.slice(0, newline)) as unknown; } catch { return undefined; }
      })());
      if (!parsed.success || parsed.data.token !== proxyToken || parsed.data.sessionId !== sessionId ||
          parsed.data.turnId !== turnId || parsed.data.runtimeScope !== runtimeScope || input.signal.aborted) {
        client.destroy(); return;
      }
      const request = parsed.data;
      const upstream = createConnection(upstreamPath);
      sockets.add(upstream);
      upstream.once("close", () => { sockets.delete(upstream); if (!client.destroyed) client.end(); });
      upstream.on("error", () => { upstream.destroy(); client.destroy(); });
      upstream.once("connect", () => {
        if (closed || input.signal.aborted) { upstream.destroy(); return; }
        upstream.write(JSON.stringify({ ...request, token: upstreamToken }) + "\n");
      });
      let responseBytes = "", responseHandled = false;
      upstream.on("data", (responseChunk) => {
        if (closed || responseHandled) return;
        responseBytes += responseChunk.toString("utf8");
        if (Buffer.byteLength(responseBytes) > MAX_BYTES) { upstream.destroy(); client.destroy(); return; }
        const end = responseBytes.indexOf("\n");
        if (end < 0) return;
        responseHandled = true;
        let value: unknown;
        try { value = JSON.parse(responseBytes.slice(0, end)); } catch { upstream.destroy(); client.destroy(); return; }
        const response = nodeReplBrowserBrokerResponseSchema.safeParse(value);
        if (!response.success || response.data.id !== request.id || closed || input.signal.aborted) {
          upstream.destroy(); client.destroy(); return;
        }
        if (response.data.ok && request.op === "execute" && response.data.result?.verification) {
          collector.record(response.data.result.verification);
        }
        client.end(JSON.stringify(response.data) + "\n");
        upstream.destroy();
      });
    });
  });
  try {
    await new Promise<void>((resolve, reject) => {
      server.once("error", reject);
      server.listen(socketPath, () => { server.off("error", reject); resolve(); });
    });
  } catch (error) { await rm(directory, { recursive: true, force: true }); throw error; }
  server.on("error", (error) => { listenerFailure = error; closed = true; collector.close(); for (const socket of sockets) socket.destroy(); });
  environment[SOCKET_ENV] = socketPath;
  environment[TOKEN_ENV] = proxyToken;
  let closing: Promise<Record<string, unknown>> | undefined;
  const close = () => closing ??= (async () => {
    closed = true;
    collector.close();
    input.signal.removeEventListener("abort", onAbort);
    for (const socket of sockets) socket.destroy();
    try {
      await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
    } finally { await rm(directory, { recursive: true, force: true }); }
    if (listenerFailure) throw listenerFailure;
    return collector.metadata(undefined);
  })();
  const onAbort = () => { void close().catch(() => undefined); };
  input.signal.addEventListener("abort", onAbort, { once: true });
  if (input.signal.aborted) await close();
  return { environment, close };
}
