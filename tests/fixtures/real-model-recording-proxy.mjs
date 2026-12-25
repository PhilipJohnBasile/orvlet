// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A real local model for Electron acceptance runs that need real token usage (rows 1509, 1513):
// the Orvlet Engine serves one MLX model folder on loopback (tests/fixtures/local-engine-endpoint.ts)
// and this proxy in front of it records every request body and the `usage` objects the engine
// reported in its responses, so a fixture can compare what Orvlet counted with what the model said.
import { mkdtemp } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startLocalEngineEndpoint } from "./local-engine-endpoint.ts";

/** Usage objects found in a JSON or server-sent-events response body. */
export function usagesIn(text) {
  const out = [];
  const take = (value) => {
    if (value && typeof value === "object" && value.usage && typeof value.usage.total_tokens === "number") out.push(value.usage);
  };
  for (const line of text.split("\n")) {
    const trimmed = line.startsWith("data:") ? line.slice(5).trim() : line.trim();
    if (!trimmed.startsWith("{")) continue;
    try {
      take(JSON.parse(trimmed));
    } catch {
      // not a JSON line
    }
  }
  if (out.length === 0) {
    try {
      take(JSON.parse(text));
    } catch {
      // not JSON
    }
  }
  return out;
}

export async function startRecordingEngineModel(library, { contextTokens = 32_768 } = {}) {
  const endpoint = await startLocalEngineEndpoint({ modelFolder: library, stateDirectory: await mkdtemp(join(tmpdir(), "orvlet-recording-engine-")), contextTokens });
  const upstream = new URL(endpoint.baseUrl);
  const turnRequests = [];
  const exchanges = [];
  const server = createServer((incoming, outgoing) => {
    const chunks = [];
    incoming.on("data", (chunk) => chunks.push(chunk));
    incoming.on("end", () => {
      const body = Buffer.concat(chunks);
      let parsed;
      try {
        parsed = JSON.parse(body.toString("utf8") || "{}");
        if (Array.isArray(parsed.tools) && parsed.tools.length > 0) turnRequests.push(parsed);
      } catch {
        // forwarded unchanged
      }
      const exchange = { at: Date.now(), path: incoming.url, request: parsed, usages: [] };
      exchanges.push(exchange);
      const forward = httpRequest({ host: upstream.hostname, port: upstream.port, path: incoming.url, method: incoming.method,
        headers: { ...incoming.headers, host: upstream.host, "content-length": String(body.length) } }, (response) => {
        outgoing.writeHead(response.statusCode ?? 502, response.headers);
        const seen = [];
        response.on("data", (chunk) => seen.push(chunk));
        response.on("end", () => {
          exchange.usages = usagesIn(Buffer.concat(seen).toString("utf8"));
          exchange.done = Date.now();
        });
        response.pipe(outgoing);
      });
      forward.on("error", (error) => { if (!outgoing.headersSent) outgoing.writeHead(502); outgoing.end(String(error)); });
      forward.end(body);
    });
  });
  await new Promise((done) => server.listen(0, "127.0.0.1", done));
  return {
    port: server.address().port,
    script: [],
    turnRequests,
    exchanges,
    engineModelId: endpoint.engineModelId,
    engineSha256: endpoint.engineSha256,
    close: async () => {
      server.closeAllConnections();
      await new Promise((done) => server.close(() => done()));
      await endpoint.close();
    },
  };
}

/** A turn has ended when every model exchange has finished and none started for `quietMs`. */
export async function modelIdle(model, quietMs = 4000, timeoutMs = 300_000) {
  const deadline = Date.now() + timeoutMs;
  let count = -1;
  let since = Date.now();
  while (Date.now() < deadline) {
    const open = model.exchanges.some((exchange) => !exchange.done);
    if (model.exchanges.length !== count || open) {
      count = model.exchanges.length;
      since = Date.now();
    } else if (Date.now() - since >= quietMs) return;
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error("Timed out: the model turn did not end");
}
