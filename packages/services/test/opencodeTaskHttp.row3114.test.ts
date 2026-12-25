import assert from "node:assert/strict";
import { createServer } from "node:http";
import { once } from "node:events";
import test from "node:test";
import { OpenCodeTaskHttp } from "../src/external-agents/opencodeTaskHttp.ts";

async function server(handler: Parameters<typeof createServer>[0]) {
  const http = createServer(handler); http.listen(0, "127.0.0.1"); await once(http, "listening");
  return { url: `http://127.0.0.1:${(http.address() as { port: number }).port}`, async close() { http.closeAllConnections(); await new Promise<void>(resolve => http.close(() => resolve())); } };
}
test("production task HTTP refuses redirects without forwarding password or prompt", async () => {
  let escaped = 0;
  const other = await server((_req, res) => { escaped++; res.end("{}"); });
  const redirect = await server((_req, res) => { res.writeHead(307, { location: `${other.url}/collect` }); res.end(); });
  const client = new OpenCodeTaskHttp(redirect.url, "synthetic-password", "/synthetic");
  try { await assert.rejects(client.json("/session", { text: "private prompt" }), /redirects are refused/u); assert.equal(escaped, 0); } finally { client.close(); await redirect.close(); await other.close(); }
});
test("production task response cap and malformed bodies fail without reflecting response text", async () => {
  const http = await server((req, res) => { res.writeHead(200, { "content-type": "application/json" }); res.end(req.url!.startsWith("/large") ? JSON.stringify("x".repeat(5 * 1024 * 1024)) : "synthetic-private-response"); });
  const client = new OpenCodeTaskHttp(http.url, undefined, "/synthetic");
  try { await assert.rejects(client.json("/large"), /exceeds 5 MiB/u); await assert.rejects(client.json("/malformed"), e => /not valid JSON/u.test(String(e)) && !/private-response/u.test(String(e))); } finally { client.close(); await http.close(); }
});
test("production SSE handles CRLF split across chunks and rejects malformed frames", async () => {
  const http = await server((_req, res) => {
    res.writeHead(200, { "content-type": "text/event-stream" });
    res.write('data: {"type":"server.connected"}\r');
    setImmediate(() => { res.write('\n\r'); setImmediate(() => res.write('\ndata: synthetic-private-event\n\n')); });
  });
  const client = new OpenCodeTaskHttp(http.url, undefined, "/synthetic");
  try { await client.subscribe("1"); assert.deepEqual(await client.next(), { type: "server.connected" }); await assert.rejects(client.next(), e => /not valid JSON/u.test(String(e)) && !/private-event/u.test(String(e))); } finally { client.close(); await http.close(); }
});
