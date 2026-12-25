// Support for tests/fixtures/oneshot-wire-cli-row2228-2287.mjs: a transparent loopback capture
// proxy between the built CLI and a live Orvlet Engine. Every request body the CLI produces is
// recorded (one JSON line each, appended to the out dir's wire-capture.jsonl); around a request
// flagged `orvlet_one_shot: true` the proxy also snapshots the engine's `/v1/cache/stats` before
// and after forwarding, so the flagged request's effect on the kept store is attributable to it
// alone. Chat forwards are serialized through a queue (the engine serializes GPU turns anyway).
// The proxy injects the engine's bearer token upstream; the CLI itself sends none.
import { appendFileSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import { createServer, request as httpRequest } from "node:http";
import { once } from "node:events";
import { join } from "node:path";

/** Fields recorded from one wire body (chat requests) or its size (anything else). */
function describeBody(parsed, body) {
  if (!parsed || typeof parsed !== "object") return { bodyBytes: body.length };
  return {
    orvlet_one_shot: parsed.orvlet_one_shot ?? null,
    orvlet_prompt_cache_eligible: parsed.orvlet_prompt_cache_eligible ?? null,
    prompt_cache_key: parsed.prompt_cache_key ?? null,
    model: parsed.model ?? null,
    stream: parsed.stream ?? null,
    toolsOffered: Array.isArray(parsed.tools) ? parsed.tools.length : 0,
    messageCount: Array.isArray(parsed.messages) ? parsed.messages.length : 0,
    systemChars: typeof parsed.messages?.[0]?.content === "string" ? parsed.messages[0].content.length : 0,
  };
}

/**
 * Starts the capture proxy on 127.0.0.1. `statsNow()` returns the engine's parsed cache stats;
 * `onCapture(record)` receives each record as the proxy logs it.
 */
export async function startCaptureProxy(input: {
  enginePort: number;
  token: string;
  outDir: string;
  statsNow(): Promise<Record<string, unknown>>;
  onCapture(record: Record<string, unknown>): void;
}): Promise<{ port: number; close(): Promise<void>; records: Record<string, unknown>[] }> {
  const records: Record<string, unknown>[] = [];
  const logPath = join(input.outDir, "wire-capture.jsonl");
  await writeFile(logPath, "");
  const append = (record: Record<string, unknown>) => {
    records.push(record);
    input.onCapture(record);
    appendFileSync(logPath, `${JSON.stringify({ at: new Date().toISOString(), ...record })}\n`);
  };
  let chatQueue: Promise<unknown> = Promise.resolve();
  const forward = (clientRequest, clientResponse, body: Buffer, record: Record<string, unknown>, done: () => void) => {
    const upstream = httpRequest(
      {
        host: "127.0.0.1",
        port: input.enginePort,
        path: clientRequest.url,
        method: clientRequest.method,
        headers: { ...clientRequest.headers, host: `127.0.0.1:${input.enginePort}`, authorization: `Bearer ${input.token}` },
      },
      (upstreamResponse) => {
        clientResponse.writeHead(upstreamResponse.statusCode ?? 502, upstreamResponse.headers);
        upstreamResponse.pipe(clientResponse);
        upstreamResponse.on("end", done);
      },
    );
    upstream.on("error", (error) => {
      record.forwardError = String(error);
      if (!clientResponse.headersSent) clientResponse.writeHead(502);
      clientResponse.end(String(error));
      done();
    });
    upstream.end(body);
  };
  const server = createServer((clientRequest, clientResponse) => {
    const chunks: Buffer[] = [];
    clientRequest.on("data", (chunk: Buffer) => chunks.push(chunk));
    clientRequest.on("end", () => {
      const body = Buffer.concat(chunks);
      let parsed;
      try { parsed = JSON.parse(body.toString("utf8") || "{}"); } catch { parsed = undefined; }
      const record = { method: clientRequest.method, url: clientRequest.url, ...describeBody(parsed, body) };
      const flagged = parsed?.orvlet_one_shot === true;
      void (async () => {
        if (!String(clientRequest.url).includes("/chat/completions")) {
          forward(clientRequest, clientResponse, body, record, () => append(record));
          return;
        }
        const previous = chatQueue;
        let release: () => void;
        chatQueue = new Promise((done) => { release = done; });
        await previous;
        try {
          if (flagged) record.statsBefore = await input.statsNow().catch((error) => ({ error: String(error) }));
          await new Promise<void>((done) => forward(clientRequest, clientResponse, body, record, done));
          if (flagged) record.statsAfter = await input.statsNow().catch((error) => ({ error: String(error) }));
          append(record);
        } finally {
          release();
        }
      })();
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return {
    port: (server.address() as { port: number }).port,
    records,
    close: async () => {
      server.closeAllConnections?.();
      await new Promise<void>((done) => server.close(() => done()));
    },
  };
}
