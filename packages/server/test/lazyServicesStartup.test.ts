import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { WebSocket } from "ws";
import { ChannelClient, Emitter, SocketProtocol, VSBuffer, type ISocket } from "@orvlet/rpc";
import { createServiceDescriptor, ServiceCollection } from "@orvlet/services";
import { createHttpServer } from "../src/http.js";

function wrapClientSocket(ws: WebSocket): ISocket {
  const onData = new Emitter<VSBuffer>();
  const onClose = new Emitter<void>();
  const onEnd = new Emitter<void>();
  ws.on("message", (raw: Buffer | ArrayBuffer | Buffer[]) => {
    const buf = Buffer.isBuffer(raw) ? raw : Buffer.from(raw as ArrayBuffer);
    onData.fire(VSBuffer.wrap(new Uint8Array(buf)));
  });
  ws.on("close", () => {
    onClose.fire();
    onEnd.fire();
  });
  return {
    onData: onData.event,
    onClose: onClose.event,
    onEnd: onEnd.event,
    write: (buffer) => {
      if (ws.readyState === ws.OPEN) ws.send(buffer.buffer);
    },
    end: () => ws.close(),
    drain: () => Promise.resolve(),
    dispose: () => ws.close(),
  };
}

test("createHttpServer serves static HTML before lazy services resolve and buffers early WebSocket RPC frames", async (t) => {
  const staticRoot = await mkdtemp(join(tmpdir(), "orvlet-lazy-http-"));
  t.after(() => rm(staticRoot, { recursive: true, force: true }));
  await mkdir(staticRoot, { recursive: true });
  await writeFile(join(staticRoot, "index.html"), "<!doctype html><title>Orvlet</title>");

  const IEcho = createServiceDescriptor<{ ping(msg: string): Promise<string> }>("echo");
  let resolveServices!: (collection: ServiceCollection) => void;
  let factoryCalls = 0;
  const servicesPromise = new Promise<ServiceCollection>((resolve) => {
    resolveServices = resolve;
  });

  const server = createHttpServer(
    () => {
      factoryCalls += 1;
      return servicesPromise;
    },
    0,
    { host: "127.0.0.1", staticRoot, spaFallback: true },
  );
  t.after(() => {
    if ("closeAllConnections" in server && typeof server.closeAllConnections === "function") {
      server.closeAllConnections();
    }
    server.close();
  });

  await new Promise<void>((resolve) => {
    if (server.listening) resolve();
    else server.once("listening", () => resolve());
  });
  const addr = server.address();
  assert.ok(addr && typeof addr === "object");
  const baseUrl = `http://127.0.0.1:${addr.port}`;

  // 1. Static index.html and /api/server-info respond immediately with zero services loaded yet.
  const htmlRes = await fetch(`${baseUrl}/`);
  assert.equal(htmlRes.status, 200);
  assert.match(await htmlRes.text(), /<title>Orvlet<\/title>/);
  assert.equal(factoryCalls, 0, "static HTML must not block on lazy services factory");

  const infoRes = await fetch(`${baseUrl}/api/server-info`);
  assert.equal(infoRes.status, 200);
  assert.equal(factoryCalls, 0);

  // 2. A WebSocket connects and sends an RPC call BEFORE lazy services resolve; frames are buffered and delivered in order.
  const ws = new WebSocket(`ws://127.0.0.1:${addr.port}/ws`, {
    headers: { Origin: baseUrl, Host: `127.0.0.1:${addr.port}` },
  });
  t.after(() => ws.terminate());
  await new Promise<void>((resolve, reject) => {
    ws.once("open", () => resolve());
    ws.once("error", reject);
  });

  const client = new ChannelClient(new SocketProtocol(wrapClientSocket(ws)));
  t.after(() => client.dispose());
  const echoProxy = client.getChannel(IEcho.channelName);
  const rpcCall = echoProxy.call<string>("ping", ["early-frame"]);

  // Release the lazy services collection AFTER the client already sent its frame on the wire.
  await new Promise((r) => setTimeout(r, 25));
  const collection = new ServiceCollection().register(IEcho, {
    ping: async (msg: string) => `pong:${msg}`,
  });
  resolveServices(collection);

  assert.equal(await rpcCall, "pong:early-frame");
  assert.equal(factoryCalls, 1);

  // 3. Static asset loopback cache serves ETag and returns 304 Not Modified without re-reading.
  const firstHtml = await fetch(`${baseUrl}/`);
  assert.equal(firstHtml.status, 200);
  const etag = firstHtml.headers.get("etag");
  assert.ok(etag && etag.startsWith('W/"'), `expected weak ETag, got ${etag}`);
  const cached304 = await fetch(`${baseUrl}/`, { headers: { "If-None-Match": etag } });
  assert.equal(cached304.status, 304);
  assert.equal(cached304.headers.get("etag"), etag);
});
