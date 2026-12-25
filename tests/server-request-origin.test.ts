// Run with: pnpm exec tsx --test tests/server-request-origin.test.ts
// The local web server refuses cross-site pages and DNS-rebound host names on /ws and /api/, with
// or without a token; its own pages and non-browser clients keep working.
import assert from "node:assert/strict";
import { request } from "node:http";
import type { AddressInfo } from "node:net";
import { test } from "node:test";
import { isAllowedServerRequest } from "../packages/server/src/requestOrigin.ts";

test("request guard: same-origin pages and clients without Origin are allowed", () => {
  const loopback = { loopbackOnly: true };
  assert.equal(isAllowedServerRequest({ ...loopback, origin: undefined, host: "127.0.0.1:3030" }), true);
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "http://127.0.0.1:3030", host: "127.0.0.1:3030" }), true);
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "http://localhost:5173", host: "localhost:5173" }), true);
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "http://[::1]:3030", host: "[::1]:3030" }), true);
  assert.equal(isAllowedServerRequest({ loopbackOnly: false, origin: "https://box.lan:3030", host: "box.lan:3030" }), true);
});

test("request guard: other sites, other ports, opaque origins and rebound host names are refused", () => {
  const loopback = { loopbackOnly: true };
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "https://evil.example", host: "127.0.0.1:3030" }), false);
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "http://127.0.0.1:8080", host: "127.0.0.1:3030" }), false);
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "null", host: "127.0.0.1:3030" }), false);
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "file://", host: "127.0.0.1:3030" }), false);
  // DNS rebinding: the page is same-origin with the rebound name, but the Host is not this machine.
  assert.equal(isAllowedServerRequest({ ...loopback, origin: "http://evil.example:3030", host: "evil.example:3030" }), false);
  assert.equal(isAllowedServerRequest({ ...loopback, origin: undefined, host: "evil.example:3030" }), false);
});

test("local server: /api and /ws refuse a cross-site page without a token configured", async (t) => {
  const { ServiceCollection } = await import("../packages/services/src/collection.ts");
  const { createHttpServer } = await import("../packages/server/src/http.ts");
  const server = createHttpServer(new ServiceCollection(), 0, { host: "127.0.0.1" });
  t.after(() => server.close());
  await new Promise((resolve) => server.once("listening", resolve));
  const { port } = server.address() as AddressInfo;
  const get = (path: string, headers: Record<string, string>) =>
    new Promise<number>((resolve, reject) => {
      const req = request({ host: "127.0.0.1", port, path, headers }, (res) => {
        res.resume();
        resolve(res.statusCode ?? 0);
      });
      req.on("error", reject);
      req.end();
    });
  assert.equal(await get("/api/server-info", {}), 200);
  assert.equal(await get("/api/server-info", { origin: `http://127.0.0.1:${port}` }), 200);
  assert.equal(await get("/api/server-info", { origin: "https://evil.example" }), 403);
  assert.equal(await get("/api/server-info", { host: `evil.example:${port}` }), 403);
  assert.equal(
    await get("/ws", {
      origin: "https://evil.example",
      connection: "Upgrade",
      upgrade: "websocket",
      "sec-websocket-version": "13",
      "sec-websocket-key": "dGhlIHNhbXBsZSBub25jZQ==",
    }),
    403,
  );
});
