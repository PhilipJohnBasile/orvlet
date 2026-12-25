// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/proxy-fetch-hardening.row3312.test.ts
// Row #3312 (specs/ssh-remote-workspaces.md): verifies all 4 proxy-fetch hardening fixes and incoming-response.ts.
import assert from "node:assert/strict";
import { getEventListeners } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import http from "node:http";
import net, { type AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { setFlagsFromString } from "node:v8";
import { runInNewContext } from "node:vm";
import test from "node:test";
import {
  UNSUPPORTED_HTTP_STATUS_CODE,
  UnsupportedHttpStatusError,
  readIncomingResponse,
  toWebResponse,
} from "../src/network/incoming-response.js";
import { createNetworkProxyFetch } from "../src/network/proxy-fetch.js";

const GC_ROUNDS = 5;
const GC_ROUND_INTERVAL_MS = 20;
const SERVER_CLOSE_TIMEOUT_MS = 1_500;
const TEST_CA_PEM = "-----BEGIN CERTIFICATE-----\nTEST\n-----END CERTIFICATE-----\n";

setFlagsFromString("--expose-gc");
const collectGarbage = runInNewContext("gc") as () => void;

async function withTempCaFile<T>(run: (caCertFile: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-proxy-fetch-row3312-"));
  const certPath = join(directory, "ca.pem");
  await writeFile(certPath, TEST_CA_PEM, "utf8");
  try {
    return await run(certPath);
  } finally {
    await rm(directory, { force: true, recursive: true });
  }
}

test("row #3312 bug 1: closes a long-lived stream when caller aborts after GC of temporary Request", async () => {
  await withTempCaFile(async (caCertFile) => {
    const serverClosed = Promise.withResolvers<void>();
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(": ready\n\n");
      response.once("close", () => serverClosed.resolve());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const fetch = createNetworkProxyFetch({ caCertFile });
      const controller = new AbortController();
      const response = await fetch(`http://127.0.0.1:${port}/stream`, {
        signal: controller.signal,
      });
      const reader = response.body!.getReader();
      await reader.read();
      const pendingRead = reader.read().catch(() => undefined);

      for (let round = 0; round < GC_ROUNDS; round += 1) {
        collectGarbage();
        await new Promise((resolve) => setTimeout(resolve, GC_ROUND_INTERVAL_MS));
      }

      controller.abort(new Error("test abort after gc"));

      const closed = await Promise.race([
        serverClosed.promise.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), SERVER_CLOSE_TIMEOUT_MS)),
      ]);
      assert.equal(closed, true);
      await pendingRead;
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("row #3312 bug 1b: preserves input Request.signal and honors explicit init.signal=null", async () => {
  await withTempCaFile(async (caCertFile) => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("ok");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const fetch = createNetworkProxyFetch({ caCertFile });
      const abortedController = new AbortController();
      abortedController.abort(new Error("already aborted"));

      // Passing a Request with an aborted signal must reject via input.signal.
      const inputReq = new Request(`http://127.0.0.1:${port}/one`, {
        signal: abortedController.signal,
      });
      await assert.rejects(fetch(inputReq), /already aborted/);

      // Explicitly passing init.signal: null clears input.signal per Fetch semantics.
      const clearedReq = new Request(`http://127.0.0.1:${port}/two`, {
        signal: abortedController.signal,
      });
      const response = await fetch(clearedReq, { signal: null });
      assert.equal(response.status, 200);
      assert.equal(await response.text(), "ok");
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("row #3312 bug 2: keeps lifetime clientRequest error listener so delayed post-close errors never throw uncaught", async () => {
  await withTempCaFile(async (caCertFile) => {
    const server = http.createServer((_request, response) => {
      response.writeHead(200, { "content-type": "text/plain" });
      response.end("done");
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    let capturedRequest: http.ClientRequest | undefined;
    const originalRequest = http.request;
    http.request = ((...args: Parameters<typeof http.request>) => {
      const req = originalRequest(...args);
      capturedRequest = req;
      return req;
    }) as typeof http.request;

    try {
      const fetch = createNetworkProxyFetch({ caCertFile });
      const response = await fetch(`http://127.0.0.1:${port}/ok`);
      assert.equal(await response.text(), "done");
      assert.ok(capturedRequest, "expected http.request to be invoked");

      if (!capturedRequest.closed) {
        await new Promise<void>((resolve) => capturedRequest!.once("close", resolve));
      }

      // Emit multiple delayed socket/TLS errors after close; none may throw unhandled.
      assert.doesNotThrow(() => {
        capturedRequest!.emit("error", new Error("late post-close socket error"));
        capturedRequest!.emit("error", new Error("late post-close tls error"));
      });
    } finally {
      http.request = originalRequest;
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("row #3312 bug 3: forwards AbortSignal to ProxyAgent so aborting during pending CONNECT tears down socket", async () => {
  const connectReceived = Promise.withResolvers<void>();
  const proxySocketClosed = Promise.withResolvers<void>();
  const proxySockets = new Set<net.Socket>();

  const proxyServer = net.createServer((socket) => {
    proxySockets.add(socket);
    let buffer = "";
    socket.on("data", (chunk) => {
      buffer += chunk.toString("latin1");
      if (buffer.includes("\r\n\r\n")) {
        connectReceived.resolve();
      }
    });
    socket.once("close", () => {
      proxySockets.delete(socket);
      proxySocketClosed.resolve();
    });
    // Intentionally never answer CONNECT so the request stalls in the proxy handshake.
  });

  await new Promise<void>((resolve) => proxyServer.listen(0, "127.0.0.1", resolve));
  const { port: proxyPort } = proxyServer.address() as AddressInfo;

  const uncaught: unknown[] = [];
  const onUncaught = (err: unknown) => uncaught.push(err);
  process.on("uncaughtException", onUncaught);

  try {
    const fetch = createNetworkProxyFetch({
      httpProxy: `http://127.0.0.1:${proxyPort}`,
    });
    const controller = new AbortController();
    const pendingFetch = fetch("https://example.invalid/connect-hang", {
      signal: controller.signal,
    });

    await connectReceived.promise;
    controller.abort(new Error("connect aborted by caller"));

    await assert.rejects(pendingFetch, /connect aborted by caller/);

    const socketClosed = await Promise.race([
      proxySocketClosed.promise.then(() => true),
      new Promise<false>((resolve) => setTimeout(() => resolve(false), SERVER_CLOSE_TIMEOUT_MS)),
    ]);
    assert.equal(socketClosed, true, "proxy CONNECT socket must close when caller aborts");

    // Let any deferred error ticks settle and verify nothing escaped unhandled.
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.deepEqual(uncaught, []);
  } finally {
    process.off("uncaughtException", onUncaught);
    for (const socket of proxySockets) socket.destroy();
    await new Promise<void>((resolve) => proxyServer.close(() => resolve()));
  }
});

test("row #3312 bug 4: incoming-response handles null-body statuses (101/103/204/205/304) and rejects out-of-range statuses cleanly", async () => {
  // Unit checks for readIncomingResponse / toWebResponse across null-body and out-of-range statuses.
  for (const status of [101, 103, 204, 205, 304]) {
    let resumed = false;
    const fakeMessage = Object.assign(new PassThrough(), {
      statusCode: status,
      statusMessage: "Status",
      headers: { "x-test": ["a", "b"] },
    });
    const origResume = fakeMessage.resume.bind(fakeMessage);
    fakeMessage.resume = () => {
      resumed = true;
      return origResume();
    };
    const incoming = readIncomingResponse(fakeMessage as unknown as http.IncomingMessage);
    assert.equal(incoming.status, status);
    assert.equal(incoming.body, null);
    assert.equal(resumed, true);
    assert.equal(incoming.headers.get("x-test"), "a, b");

    if (status < 200) {
      assert.throws(
        () => toWebResponse(incoming),
        (err: unknown) =>
          err instanceof UnsupportedHttpStatusError &&
          err instanceof TypeError &&
          err.code === UNSUPPORTED_HTTP_STATUS_CODE &&
          err.status === status,
      );
    } else {
      const response = toWebResponse(incoming);
      assert.equal(response.status, status);
      assert.equal(response.body, null);
    }
  }

  for (const invalidStatus of [199, 600, 999]) {
    assert.throws(
      () =>
        toWebResponse({
          status: invalidStatus,
          statusText: "Invalid",
          headers: new Headers(),
          body: null,
        }),
      (err: unknown) =>
        err instanceof UnsupportedHttpStatusError &&
        err instanceof TypeError &&
        err.code === UNSUPPORTED_HTTP_STATUS_CODE &&
        err.status === invalidStatus,
    );
  }

  // Missing statusCode falls back to 502.
  const missingMessage = Object.assign(new PassThrough(), {
    statusCode: undefined,
    statusMessage: undefined,
    headers: {},
  });
  missingMessage.end();
  const missingIncoming = readIncomingResponse(missingMessage as unknown as http.IncomingMessage);
  assert.equal(missingIncoming.status, 502);
  assert.equal(toWebResponse(missingIncoming).status, 502);

  // End-to-end checks via createNetworkProxyFetch: 204/205/304 succeed, 999 rejects cleanly without crashing.
  await withTempCaFile(async (caCertFile) => {
    const httpServer = http.createServer((request, response) => {
      const code = Number(request.url?.slice(1) ?? "200");
      response.writeHead(code, { "x-status": String(code) });
      response.end();
    });
    await new Promise<void>((resolve) => httpServer.listen(0, "127.0.0.1", resolve));
    const { port: httpPort } = httpServer.address() as AddressInfo;

    const rawServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end("HTTP/1.1 999 Request Denied\r\nContent-Length: 4\r\nConnection: close\r\n\r\ndeny");
      });
    });
    await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
    const { port: rawPort } = rawServer.address() as AddressInfo;

    try {
      const fetch = createNetworkProxyFetch({ caCertFile });
      for (const status of [204, 205, 304]) {
        const res = await fetch(`http://127.0.0.1:${httpPort}/${status}`);
        assert.equal(res.status, status);
        assert.equal(res.body, null);
        assert.equal(res.headers.get("x-status"), String(status));
        assert.equal(await res.text(), "");
      }

      await assert.rejects(
        fetch(`http://127.0.0.1:${rawPort}/denied`),
        (err: unknown) =>
          err instanceof UnsupportedHttpStatusError &&
          err instanceof TypeError &&
          err.code === UNSUPPORTED_HTTP_STATUS_CODE &&
          err.status === 999,
      );
    } finally {
      httpServer.closeAllConnections();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });
});

test("row #3312 hardening: cancelling Response.body tears down HTTP request/socket with zero listener leaks", async () => {
  await withTempCaFile(async (caCertFile) => {
    const closeSignals: PromiseWithResolvers<void>[] = [];
    const server = http.createServer((_request, response) => {
      const closed = Promise.withResolvers<void>();
      closeSignals.push(closed);
      response.writeHead(200, {
        "content-type": "text/event-stream",
        connection: "keep-alive",
      });
      response.write(": open\n\n");
      response.once("close", () => closed.resolve());
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    const { port } = server.address() as AddressInfo;

    try {
      const fetch = createNetworkProxyFetch({ caCertFile });
      const sharedController = new AbortController();

      // Case 1: cancel response.body immediately without reading.
      const res1 = await fetch(`http://127.0.0.1:${port}/stream-1`, {
        signal: sharedController.signal,
      });
      await res1.body!.cancel("caller cancelled immediately");
      const closed1 = await Promise.race([
        closeSignals[0]!.promise.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), SERVER_CLOSE_TIMEOUT_MS)),
      ]);
      assert.equal(closed1, true, "server socket must close when response.body.cancel() is called");
      assert.equal(getEventListeners(sharedController.signal, "abort").length, 0);

      // Case 2: read one chunk then cancel reader; shared AbortSignal still has zero leaked listeners.
      const res2 = await fetch(`http://127.0.0.1:${port}/stream-2`, {
        signal: sharedController.signal,
      });
      const reader = res2.body!.getReader();
      const first = await reader.read();
      assert.equal(first.done, false);
      await reader.cancel("caller cancelled mid-stream");
      const closed2 = await Promise.race([
        closeSignals[1]!.promise.then(() => true),
        new Promise<false>((resolve) => setTimeout(() => resolve(false), SERVER_CLOSE_TIMEOUT_MS)),
      ]);
      assert.equal(closed2, true, "server socket must close when reader.cancel() is called");
      assert.equal(getEventListeners(sharedController.signal, "abort").length, 0);
    } finally {
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

test("row #3312 hardening: malformed headers and invalid statusText never throw inside http.request callback", async () => {
  // Unit verification: invalid header names, CR/LF/NUL/non-ByteString header values, and invalid statusText.
  const fakeMessage = Object.assign(new PassThrough(), {
    statusCode: 200,
    statusMessage: "OK\r\nBad\x00\u2603",
    headers: {
      "x-valid": "kept",
      "bad header name": "ignored",
      "x-crlf": "bad\r\nvalue",
      "x-nul": "bad\x00value",
      "x-unicode": "snow-\u2603",
      "x-multi": ["good-1", "bad\u2603", "good-2"],
    },
  });
  fakeMessage.end("hello");

  const webResponse = toWebResponse(readIncomingResponse(fakeMessage as unknown as http.IncomingMessage));
  assert.equal(webResponse.status, 200);
  assert.equal(webResponse.statusText, "OKBad");
  assert.equal(webResponse.headers.get("x-valid"), "kept");
  assert.equal(webResponse.headers.get("x-multi"), "good-1, good-2");
  assert.equal(webResponse.headers.get("x-unicode"), null);
  assert.equal(await webResponse.text(), "hello");

  // End-to-end check over loopback TCP with a raw response carrying invalid statusText/header bytes.
  await withTempCaFile(async (caCertFile) => {
    const rawServer = net.createServer((socket) => {
      socket.once("data", () => {
        socket.end(
          "HTTP/1.1 200 OK\tFine\r\nX-Good: yes\r\nContent-Length: 2\r\nConnection: close\r\n\r\nok",
        );
      });
    });
    await new Promise<void>((resolve) => rawServer.listen(0, "127.0.0.1", resolve));
    const { port } = rawServer.address() as AddressInfo;

    try {
      const fetch = createNetworkProxyFetch({ caCertFile });
      const response = await fetch(`http://127.0.0.1:${port}/raw`);
      assert.equal(response.status, 200);
      assert.equal(response.headers.get("x-good"), "yes");
      assert.equal(await response.text(), "ok");
    } finally {
      await new Promise<void>((resolve) => rawServer.close(() => resolve()));
    }
  });
});
