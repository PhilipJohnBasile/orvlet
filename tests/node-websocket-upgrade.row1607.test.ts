// Run with: pnpm exec tsx --test tests/node-websocket-upgrade.row1607.test.ts
// The local web server's in-repo WebSocket upgrade adapter, which replaced @hono/node-ws
// (specs/release-provenance-sbom.md, "In-repo replacements"; ledger row 1607). Every upgrade runs the
// full Hono app first: the origin/host guard and the token still refuse, /ws/host still needs a fresh
// one-time host capability, an unknown remote id closes with 4004, and an accepted socket carries RPC.
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { WebSocket } from "ws";

async function startServer(options: { authToken?: string } = {}) {
  const { ServiceCollection } = await import("../packages/services/src/collection.ts");
  const { createHttpServer } = await import("../packages/server/src/http.ts");
  const server = createHttpServer(new ServiceCollection(), 0, { host: "127.0.0.1", ...options });
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  return { server, port };
}

type Outcome = { kind: "open"; ws: WebSocket } | { kind: "refused"; status: number };

function connect(port: number, path: string, headers: Record<string, string> = {}) {
  return new Promise<Outcome>((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}${path}`, { headers });
    ws.once("open", () => resolve({ kind: "open", ws }));
    ws.once("unexpected-response", (_req, res) => {
      res.resume();
      resolve({ kind: "refused", status: res.statusCode ?? 0 });
    });
    ws.once("error", reject);
  });
}

function closed(ws: WebSocket) {
  return new Promise<{ code: number; reason: string }>((resolve) =>
    ws.once("close", (code, reason) => resolve({ code, reason: reason.toString() })),
  );
}

function post(port: number, path: string) {
  return new Promise<{ status: number; body: string }>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path, method: "POST" }, (res) => {
      let body = "";
      res.setEncoding("utf8");
      res.on("data", (chunk) => (body += chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body }));
    });
    req.on("error", reject);
    req.end();
  });
}

test("/ws accepts a same-machine client and keeps the socket open", async (t) => {
  const { server, port } = await startServer();
  t.after(() => server.close());
  const outcome = await connect(port, "/ws");
  assert.equal(outcome.kind, "open");
  if (outcome.kind !== "open") return;
  assert.equal(outcome.ws.readyState, WebSocket.OPEN);
  const done = closed(outcome.ws);
  outcome.ws.close(1000, "bye");
  assert.equal((await done).code, 1000);
});

test("the request guard still refuses a cross-site page and a rebound host before the handshake", async (t) => {
  const { server, port } = await startServer();
  t.after(() => server.close());
  assert.deepEqual(await connect(port, "/ws", { origin: "https://evil.example" }), { kind: "refused", status: 403 });
  assert.deepEqual(await connect(port, "/ws", { host: `evil.example:${port}` }), { kind: "refused", status: 403 });
});

test("with a token configured, an upgrade without the token is refused with 401", async (t) => {
  const { server, port } = await startServer({ authToken: "test-token-row1607" });
  t.after(() => server.close());
  assert.deepEqual(await connect(port, "/ws"), { kind: "refused", status: 401 });
});

test("/ws/host needs a fresh host capability, and each capability opens one socket", async (t) => {
  const { server, port } = await startServer();
  t.after(() => server.close());
  const { ORVLET_RPC_HOST_CAPABILITY_HEADER } = await import("../packages/shared/src/channels.ts");
  assert.deepEqual(await connect(port, "/ws/host"), { kind: "refused", status: 401 });
  assert.deepEqual(await connect(port, "/ws/host", { [ORVLET_RPC_HOST_CAPABILITY_HEADER]: "forged" }), {
    kind: "refused",
    status: 401,
  });
  const issued = await post(port, "/api/rpc-host-capability");
  assert.equal(issued.status, 200);
  const { capability } = JSON.parse(issued.body) as { capability: string };
  const first = await connect(port, "/ws/host", { [ORVLET_RPC_HOST_CAPABILITY_HEADER]: capability });
  assert.equal(first.kind, "open");
  if (first.kind === "open") first.ws.close();
  assert.deepEqual(await connect(port, "/ws/host", { [ORVLET_RPC_HOST_CAPABILITY_HEADER]: capability }), {
    kind: "refused",
    status: 401,
  });
});

test("an unknown remote connection id opens and closes with 4004", async (t) => {
  const { server, port } = await startServer();
  t.after(() => server.close());
  const outcome = await connect(port, "/ws/remote/unknown-id");
  assert.equal(outcome.kind, "open");
  if (outcome.kind !== "open") return;
  assert.deepEqual(await closed(outcome.ws), { code: 4004, reason: "Remote connection not found" });
});

test("an upgrade to a path without a WebSocket route gets the app's status, not a socket", async (t) => {
  const { server, port } = await startServer();
  t.after(() => server.close());
  assert.deepEqual(await connect(port, "/api/server-info"), { kind: "refused", status: 200 });
  assert.deepEqual(await connect(port, "/no-such-route"), { kind: "refused", status: 404 });
});

test("a plain GET of /ws without an upgrade is not turned into a socket", async (t) => {
  const { server, port } = await startServer();
  t.after(() => server.close());
  const status = await new Promise<number>((resolve, reject) => {
    const req = request({ host: "127.0.0.1", port, path: "/ws" }, (res) => {
      res.resume();
      resolve(res.statusCode ?? 0);
    });
    req.on("error", reject);
    req.end();
  });
  assert.equal(status, 404);
});
