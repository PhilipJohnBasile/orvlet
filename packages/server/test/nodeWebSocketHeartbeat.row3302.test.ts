// CPU-only test for row #3302 (specs/runtime-scaling.md):
// verifies Node HTTP/WebSocket upgrade bridge sends periodic protocol pings and cleans up on close.
import assert from "node:assert/strict";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { Hono } from "hono";
import { WebSocket } from "ws";
import {
  DEFAULT_WS_HEARTBEAT_INTERVAL_MS,
  createNodeWebSocketUpgrade,
} from "../src/nodeWebSocketUpgrade.js";

test("createNodeWebSocketUpgrade defaults to 20s heartbeat and sends live protocol ping frames", async () => {
  assert.equal(DEFAULT_WS_HEARTBEAT_INTERVAL_MS, 20_000);

  const app = new Hono();
  const upgrade = createNodeWebSocketUpgrade(app, () => {}, { heartbeatIntervalMs: 30 });
  app.get(
    "/ws",
    upgrade.webSocketRoute((ws) => {
      ws.send("ready");
    }),
  );

  const server = createServer((_req, res) => {
    res.writeHead(404);
    res.end();
  });
  upgrade.attach(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;

  try {
    let pingCount = 0;
    const client = new WebSocket(`ws://127.0.0.1:${port}/ws`);
    await new Promise<void>((resolve, reject) => {
      const timeout = setTimeout(() => reject(new Error("timed out waiting for WebSocket pings")), 2_000);
      client.on("ping", () => {
        pingCount += 1;
        if (pingCount >= 2) {
          clearTimeout(timeout);
          resolve();
        }
      });
      client.on("error", (err) => {
        clearTimeout(timeout);
        reject(err);
      });
    });
    assert.ok(pingCount >= 2);
    client.close();
    await new Promise<void>((resolve) => client.once("close", resolve));
  } finally {
    await new Promise<void>((resolve, reject) => server.close((e) => (e ? reject(e) : resolve())));
  }
});
