import assert from "node:assert/strict";
import { getEventListeners, once } from "node:events";
import net from "node:net";
import test from "node:test";
import { setTimeout as delay } from "node:timers/promises";
import { createNetworkProxyFetch } from "../src/network/proxy-fetch.js";

const host = "destination.invalid";
const address = Buffer.from(host);
const connect = Buffer.from([5, 1, 0, 3, address.length, ...address, 0, 80]);
const ipv4 = Buffer.from([5, 0, 0, 1, 127, 0, 0, 1, 0, 80]);
const ipv6 = Buffer.from([5, 0, 0, 4, ...Buffer.alloc(15), 1, 0, 80]);
const domain = Buffer.from([5, 0, 0, 3, 3, ...Buffer.from("box"), 0, 80]);

// This peer responds on the accepted socket. It cannot resolve or forward the test address.
async function withPeer(
  respond: (socket: net.Socket) => void,
  exercise: (fetch: ReturnType<typeof createNetworkProxyFetch>, closed: Promise<void>) => Promise<void>,
  auth?: { credentials?: string; greeting?: number; reply?: readonly number[]; paused?: () => void },
  rejectAfter?: "greeting" | "password" | "connect",
) {
  const credentials = auth ? (auth.credentials ?? "u%40x:p%3Ax") : "";
  const closed = Promise.withResolvers<void>();
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => {
    sockets.add(socket);
    socket.on("error", (error: NodeJS.ErrnoException) => {
      // A cancelled handshake can reset a peer with unread reply bytes.
      if (error.code !== "ECONNRESET") throw error;
    });
    socket.once("close", () => {
      sockets.delete(socket);
      closed.resolve();
    });
    let bytes = Buffer.alloc(0);
    let phase = 0;
    socket.on("data", (chunk: Buffer) => {
      if (rejectAfter === "greeting" && phase !== 0) assert.fail("unexpected data after greeting");
      if (rejectAfter === "password" && phase === 1) assert.fail("CONNECT after rejected credentials");
      if (rejectAfter === "connect" && phase === 2) assert.fail("HTTP after rejected CONNECT");
      bytes = Buffer.concat([bytes, chunk]);
      if (phase === -3) assert.fail("a rejected greeting must not send credentials or a target");
      if (phase === 0 && bytes.length >= (credentials ? 4 : 3)) {
        assert.deepEqual(bytes, Buffer.from(credentials ? [5, 2, 0, 2] : [5, 1, 0]));
        socket.write(Buffer.from([5, auth?.greeting ?? (auth ? 2 : 0)]));
        if (auth?.greeting !== undefined || auth?.credentials !== undefined) phase = -4;
        else if (auth) phase = -2;
      } else if (phase === -1 && bytes.length >= 9) {
        assert.deepEqual(bytes, Buffer.from([1, 3, ...Buffer.from("u@x"), 3, ...Buffer.from("p:x")]));
        socket.write(Buffer.from(auth?.reply ?? [1, 0]));
        auth?.paused?.();
        phase = 0;
      } else if (phase === 1 && bytes.length >= connect.length) {
        assert.deepEqual(bytes, connect);
        respond(socket);
      } else if (phase === 2 && bytes.includes("\r\n\r\n")) {
        assert.match(bytes.toString("latin1"), /^GET \/check HTTP\/1\.1\r\n/);
        socket.end("HTTP/1.1 200 OK\r\nContent-Length: 2\r\nConnection: close\r\n\r\nOK");
      } else return;
      bytes = Buffer.alloc(0);
      phase++;
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  try {
    const endpoint = server.address();
    assert.ok(endpoint && typeof endpoint !== "string");
    const send = createNetworkProxyFetch({
      httpProxy: "socks5h://" + (credentials ? credentials + "@" : "") + "127.0.0.1:" + endpoint.port,
      env: {},
      fetch: async () => assert.fail("unexpected direct fetch"),
    });
    await exercise(send, closed.promise);
  } finally {
    for (const socket of sockets) socket.destroy();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
}

const url = "http://" + host + "/check";
for (const [name, reply] of [["IPv4", ipv4], ["domain", domain], ["IPv6", ipv6]] as const) {
  test("SOCKS5 preserves a complete " + name + " reply in one write", async () => {
    await withPeer((socket) => socket.write(reply), async (send) => {
      const result = await send(url, { signal: AbortSignal.timeout(3000) });
      assert.equal(await result.text(), "OK");
    });
  });
}

test("SOCKS5 accepts a split header and a split address", async () => {
  await withPeer((socket) => {
    socket.write(domain.subarray(0, 2));
    setTimeout(() => socket.write(domain.subarray(2, 7)), 10);
    setTimeout(() => socket.write(domain.subarray(7)), 40);
  }, async (send) => {
    const result = await send(url, { signal: AbortSignal.timeout(3000) });
    assert.equal(await result.text(), "OK");
  });
});

test("SOCKS5 rejects a peer closing halfway through the address", async () => {
  await withPeer((socket) => socket.end(ipv4.subarray(0, 7)), async (send) => {
    await assert.rejects(send(url, { signal: AbortSignal.timeout(3000) }), /closed connection unexpectedly/);
  });
});

test("SOCKS5 cancellation closes a partial reply and detaches the signal", { timeout: 5000 }, async () => {
  const ready = Promise.withResolvers<void>();
  await withPeer((socket) => {
    socket.write(ipv6.subarray(0, 6));
    ready.resolve();
  }, async (send, closed) => {
    const controller = new AbortController();
    const pending = send(url, { signal: controller.signal });
    await ready.promise;
    await delay(10);
    controller.abort(new Error("cancel paused proxy"));
    await assert.rejects(pending, /cancel paused proxy/);
    await closed;
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  });
});

test("SOCKS5 authenticates using the decoded credential bytes", { timeout: 5000 }, async () => {
  await withPeer(socket => socket.write(ipv4), async (send, closed) => {
    assert.equal(await (await send(url)).text(), "OK");
    await closed;
  }, {});
});

test("aborting during the password response closes a peer that stays open", { timeout: 5000 }, async () => {
  const waiting = Promise.withResolvers<void>();
  await withPeer(() => assert.fail("CONNECT after cancelled authentication"), async (send, closed) => {
    const controller = new AbortController();
    const answer = send(url, { signal: controller.signal });
    await waiting.promise;
    controller.abort(new Error("stop authentication"));
    await assert.rejects(answer, /stop authentication/);
    await closed;
    assert.equal(getEventListeners(controller.signal, "abort").length, 0);
  }, { reply: [1], paused: () => waiting.resolve() });
});

for (const [reason, auth] of [
  ["unoffered password method", { greeting: 2, credentials: "" }],
  ["unsupported method", { greeting: 7 }],
  ["incorrect version", { reply: [3, 0] }],
  ["bad credentials", { reply: [1, 1] }],
] as const) {
  test("SOCKS5 releases the socket on " + reason, { timeout: 5000 }, async () => {
    await withPeer(socket => socket.write(ipv4), async (send, closed) => {
      await assert.rejects(send(url), /SOCKS5.*auth/iu);
      await closed;
    }, auth, "greeting" in auth ? "greeting" : "password");
  });
}

for (const [reason, data] of [
  ["unsupported address type", [5, 0, 0, 5]],
  ["invalid reserved field", [5, 0, 1, 1, 127, 0, 0, 1, 0, 80]],
  ["empty domain", [5, 0, 0, 3, 0, 0, 80]],
] as const) {
  test("SOCKS5 rejects " + reason + " before sending HTTP", { timeout: 5000 }, async () => {
    await withPeer(socket => socket.write(Buffer.from(data)), async (send, closed) => {
      await assert.rejects(send(url), /SOCKS5/);
      await closed;
    }, undefined, "connect");
  });
}

for (const [field, credentials] of [
  ["empty username", ":password"],
  ["empty password", "user:"],
  ["256-byte username", "a".repeat(256) + ":password"],
  ["256-byte password", "user:" + encodeURIComponent("\u00e9".repeat(128))],
] as const) {
  test("SOCKS5 closes without sending " + field, { timeout: 5000 }, async () => {
    await withPeer(() => assert.fail("unexpected CONNECT"), async (send, closed) => {
      await assert.rejects(send(url), /SOCKS5 authentication fields must contain 1 to 255 bytes/);
      await closed;
    }, { credentials });
  });
}

test("SOCKS5 refuses a host that cannot fit the one-byte domain length", { timeout: 5000 }, async () => {
  const tooLong = "x.".repeat(124) + "invalidx";
  assert.equal(tooLong.length, 256);
  await withPeer(() => assert.fail("oversized CONNECT"), async (send, closed) => {
    await assert.rejects(send("http://" + tooLong + "/check"), /Invalid SOCKS5 host length/);
    await closed;
  }, undefined, "greeting");
});
