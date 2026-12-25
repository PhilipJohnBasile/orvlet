// Row 2414: the app's approved remote media fetch goes through the URL guard (specs/media-url-fetch-guard.md).
import assert from "node:assert/strict";
import { createServer } from "node:http";
import { createServer as createNetServer } from "node:net";
import test from "node:test";
import { fetchMediaDataUrl, pinnedHop } from "../packages/desktop/src/main/mediaFetch/mediaFetch.ts";

const PUBLIC = async () => ["93.184.216.34"];
const png = new Uint8Array([0x89, 0x50, 0x4e, 0x47]);

function hops(responses: Record<string, () => Response>) {
  const calls: string[] = [];
  return {
    calls,
    fetchHop: async (url: URL) => {
      calls.push(url.toString());
      const make = responses[url.toString()];
      if (!make) throw new Error(`unexpected request to ${url}`);
      return make();
    },
  };
}

test("a public image URL is fetched and returned as a data URL", async () => {
  const h = hops({ "https://img.example/a.png": () => new Response(png, { status: 200, headers: { "content-type": "image/png" } }) });
  const result = await fetchMediaDataUrl("https://img.example/a.png", { resolve: PUBLIC, fetchHop: h.fetchHop });
  assert.equal(result.ok, true);
  if (result.ok) assert.equal(result.dataUrl, `data:image/png;base64,${Buffer.from(png).toString("base64")}`);
});

test("a private, loopback, carrier-grade NAT or zero-network address is refused before any request", async () => {
  for (const url of ["http://127.0.0.1/a.png", "http://10.0.0.5/a.png", "http://100.64.0.1/a.png", "http://0.0.0.0/a.png", "http://[::1]/a.png"]) {
    const h = hops({});
    const result = await fetchMediaDataUrl(url, { resolve: PUBLIC, fetchHop: h.fetchHop });
    assert.deepEqual(result, { ok: false, reason: "blockedAddress" }, url);
    assert.equal(h.calls.length, 0, `${url} sent no request`);
  }
});

test("a redirect into a private address is refused on that hop, and a mixed DNS answer is refused", async () => {
  const h = hops({ "https://img.example/r": () => new Response(null, { status: 302, headers: { location: "http://10.0.0.5/secret.png" } }) });
  const redirected = await fetchMediaDataUrl("https://img.example/r", {
    resolve: async (host) => (host === "img.example" ? ["93.184.216.34"] : ["10.0.0.5"]),
    fetchHop: h.fetchHop,
  });
  assert.deepEqual(redirected, { ok: false, reason: "blockedAddress" });
  assert.deepEqual(h.calls, ["https://img.example/r"], "only the first hop was requested");
  const mixed = await fetchMediaDataUrl("https://rebind.example/a.png", { resolve: async () => ["93.184.216.34", "192.168.1.5"], fetchHop: h.fetchHop });
  assert.deepEqual(mixed, { ok: false, reason: "blockedAddress" });
});

test("a non-media type and an oversize body are refused", async () => {
  const html = hops({ "https://img.example/p": () => new Response("<html>", { status: 200, headers: { "content-type": "text/html" } }) });
  assert.deepEqual(await fetchMediaDataUrl("https://img.example/p", { resolve: PUBLIC, fetchHop: html.fetchHop }), { ok: false, reason: "notMedia" });
  const big = hops({ "https://img.example/b": () => new Response(new Uint8Array(2048), { status: 200, headers: { "content-type": "image/png" } }) });
  assert.deepEqual(await fetchMediaDataUrl("https://img.example/b", { resolve: PUBLIC, fetchHop: big.fetchHop, maxBytes: 1024 }), { ok: false, reason: "tooLarge" });
});

test("pinnedHop supports options.all hostname lookups without ERR_INVALID_IP_ADDRESS", async () => {
  const server = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.end(png);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  const port = typeof address === "object" && address ? address.port : 0;
  try {
    const response = await pinnedHop(new URL(`http://media-host.invalid:${port}/a.png`), "127.0.0.1");
    assert.equal(response.status, 200);
    assert.deepEqual(new Uint8Array(await response.arrayBuffer()), png);
  } finally {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  }
});

test("a mid-body stream error returns failed instead of truncating to ok: true", async () => {
  const broken = new ReadableStream<Uint8Array>({
    start(controller) {
      controller.enqueue(png.subarray(0, 2));
      controller.error(new Error("socket reset"));
    },
  });
  const h = hops({ "https://img.example/broken.png": () => new Response(broken, { status: 200, headers: { "content-type": "image/png" } }) });
  assert.deepEqual(await fetchMediaDataUrl("https://img.example/broken.png", { resolve: PUBLIC, fetchHop: h.fetchHop }), {
    ok: false,
    reason: "failed",
  });
});

test("a redirect target failing the per-hop embed policy is refused before fetching it", async () => {
  const h = hops({ "https://allowed.example/r": () => new Response(null, { status: 302, headers: { location: "https://blocked.example/x.png" } }) });
  const result = await fetchMediaDataUrl("https://allowed.example/r", {
    resolve: PUBLIC,
    fetchHop: h.fetchHop,
    isAllowedUrl: (url) => new URL(url).hostname === "allowed.example",
  });
  assert.deepEqual(result, { ok: false, reason: "blockedAddress" });
  assert.deepEqual(h.calls, ["https://allowed.example/r"]);
});

test("pinnedHop handles 204/205 null-body statuses and rejects out-of-range statuses without uncaughtException", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);
  try {
    const serveRaw = async (rawHttp: string, fn: (port: number) => Promise<void>) => {
      const sockServer = createNetServer((socket) => {
        socket.once("data", () => {
          socket.end(rawHttp);
        });
      });
      await new Promise<void>((resolve) => sockServer.listen(0, "127.0.0.1", resolve));
      const addr = sockServer.address();
      const port = typeof addr === "object" && addr ? addr.port : 0;
      try {
        await fn(port);
      } finally {
        await new Promise<void>((resolve) => sockServer.close(() => resolve()));
      }
    };

    for (const status of [204, 205]) {
      await serveRaw(`HTTP/1.1 ${status} No Content\r\nConnection: close\r\n\r\n`, async (port) => {
        const res = await pinnedHop(new URL(`http://media-host.invalid:${port}/empty`), "127.0.0.1");
        assert.equal(res.status, status);
        assert.equal(res.body, null);
      });
    }

    await serveRaw("HTTP/1.1 999 Weird Status\r\nContent-Length: 0\r\nConnection: close\r\n\r\n", async (port) => {
      await assert.rejects(
        () => pinnedHop(new URL(`http://media-host.invalid:${port}/weird`), "127.0.0.1"),
        /invalid HTTP status 999/iu,
      );
    });
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

test("pinnedHop destroys endless 3xx redirect bodies, rejects 101 Upgrade, and honors overall deadline", async () => {
  // 1. Endless 302 redirect body must be destroyed immediately rather than drained unboundedly.
  let redirectSocketClosed = false;
  let bytesWritten = 0;
  const redirectServer = createNetServer((socket) => {
    socket.once("data", () => {
      socket.write("HTTP/1.1 302 Found\r\nLocation: https://img.example/next.png\r\nTransfer-Encoding: chunked\r\n\r\n");
      const chunk = `${(16384).toString(16)}\r\n${"A".repeat(16384)}\r\n`;
      const interval = setInterval(() => {
        if (socket.destroyed) {
          clearInterval(interval);
          return;
        }
        bytesWritten += chunk.length;
        socket.write(chunk);
      }, 5);
      socket.once("close", () => {
        redirectSocketClosed = true;
        clearInterval(interval);
      });
    });
  });
  await new Promise<void>((resolve) => redirectServer.listen(0, "127.0.0.1", resolve));
  const redirectPort = (redirectServer.address() as { port: number }).port;
  try {
    const res = await pinnedHop(new URL(`http://media-host.invalid:${redirectPort}/r`), "127.0.0.1");
    assert.equal(res.status, 302);
    assert.equal(res.headers.get("location"), "https://img.example/next.png");
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(redirectSocketClosed, true, "3xx redirect socket must be destroyed promptly");
    assert.ok(bytesWritten < 256 * 1024, `expected bounded writes, got ${bytesWritten}`);
  } finally {
    await new Promise<void>((resolve) => redirectServer.close(() => resolve()));
  }

  // 2. 101 Switching Protocols with Upgrade headers must reject cleanly instead of hanging.
  const upgradeServer = createNetServer((socket) => {
    socket.once("data", () => {
      socket.write("HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\n\r\n");
    });
  });
  await new Promise<void>((resolve) => upgradeServer.listen(0, "127.0.0.1", resolve));
  const upgradePort = (upgradeServer.address() as { port: number }).port;
  try {
    await assert.rejects(
      () => pinnedHop(new URL(`http://media-host.invalid:${upgradePort}/ws`), "127.0.0.1"),
      /unexpected HTTP upgrade/iu,
    );
  } finally {
    await new Promise<void>((resolve) => upgradeServer.close(() => resolve()));
  }

  // 3. Overall timeoutMs deadline aborts slow-drip 200 bodies instead of resetting on each chunk.
  const timers: ReturnType<typeof setInterval>[] = [];
  const dripServer = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "image/png" });
    res.write(png);
    const interval = setInterval(() => {
      if (!res.destroyed) res.write(Buffer.from([0x00]));
    }, 60);
    timers.push(interval);
    res.once("close", () => clearInterval(interval));
  });
  await new Promise<void>((resolve) => dripServer.listen(0, "127.0.0.1", resolve));
  const dripPort = (dripServer.address() as { port: number }).port;
  try {
    const started = Date.now();
    const res = await fetchMediaDataUrl(`http://media-host.invalid:${dripPort}/slow.png`, {
      resolve: PUBLIC,
      fetchHop: (url, _addr, signal) => pinnedHop(url, "127.0.0.1", signal),
      timeoutMs: 250,
    });
    assert.deepEqual(res, { ok: false, reason: "failed" });
    assert.ok(Date.now() - started < 2_000, "overall deadline must settle promptly");
  } finally {
    for (const t of timers) clearInterval(t);
    await new Promise<void>((resolve) => dripServer.close(() => resolve()));
  }
});
