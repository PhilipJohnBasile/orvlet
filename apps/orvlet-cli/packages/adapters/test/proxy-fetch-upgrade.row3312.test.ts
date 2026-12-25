import assert from "node:assert/strict";
import { once } from "node:events";
import http from "node:http";
import test from "node:test";
import { UnsupportedHttpStatusError } from "../src/network/incoming-response.js";
import { createNetworkProxyFetch } from "../src/network/proxy-fetch.js";

test("proxy fetch rejects an unexpected HTTP 101 and closes the upgraded socket", { timeout: 10_000 }, async () => {
  const closed = Promise.withResolvers<void>();
  const server = http.createServer((request, reply) => {
    assert.equal(request.url, "http://upgrade.invalid/unexpected");
    const socket = reply.socket;
    assert.ok(socket);
    socket.once("close", () => closed.resolve());
    socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: example\r\n\r\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const address = server.address();
    assert.ok(address && typeof address === "object");
    const fetch = createNetworkProxyFetch({ httpProxy: "http://127.0.0.1:" + address.port, env: {} });
    const signal = AbortSignal.timeout(4_000);
    await assert.rejects(fetch("http://upgrade.invalid/unexpected", { signal }), (error) =>
      error instanceof UnsupportedHttpStatusError && error.status === 101 && !signal.aborted);
    await closed.promise;
  } finally {
    server.closeAllConnections();
    server.close();
  }
});
