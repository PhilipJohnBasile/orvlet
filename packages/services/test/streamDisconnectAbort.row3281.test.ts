// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test packages/services/test/streamDisconnectAbort.row3281.test.ts
// Ledger row 3281 (specs/llama-swap-basalt-and-disconnect-abort.md): real local loopback HTTP
// integration tests proving mid-stream client socket EOF aborts upstream generation, triggers
// explicit backend slot cancellation, and releases slots in <500ms.
import assert from "node:assert/strict";
import { createServer, request as httpRequest, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import {
  DISCONNECT_ABORT_BUDGET_MS,
  forwardSseWithDisconnectAbort,
  StreamDisconnectAbortTracker,
  type ForwardSseResult,
} from "../src/local-models/streamDisconnectAbort.js";

async function listen(server: ReturnType<typeof createServer>): Promise<number> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return (server.address() as AddressInfo).port;
}

async function closeServer(server: ReturnType<typeof createServer>): Promise<void> {
  await new Promise<void>((resolve) => {
    server.closeAllConnections();
    server.close(() => resolve());
  });
}

test("mid-stream client socket EOF aborts upstream SSE generation, triggers backend cancel, and releases slot in <500ms", async () => {
  let upstreamAborted = false;
  let upstreamAbortedAtMs: number | null = null;
  let upstreamTokensWritten = 0;
  let upstreamTimer: NodeJS.Timeout | undefined;
  let upstreamResolveAbort: (() => void) | undefined;
  const upstreamAbortPromise = new Promise<void>((resolve) => {
    upstreamResolveAbort = resolve;
  });

  // Real loopback upstream SSE inference mock (keeps streaming tokens until client/proxy disconnects).
  const upstreamServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, {
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache",
      connection: "keep-alive",
    });
    const markAborted = () => {
      if (upstreamAborted) return;
      upstreamAborted = true;
      upstreamAbortedAtMs = performance.now();
      if (upstreamTimer) clearInterval(upstreamTimer);
      upstreamResolveAbort?.();
    };
    req.once("aborted", markAborted);
    res.once("close", () => {
      if (!res.writableEnded) markAborted();
    });

    const emitToken = () => {
      if (upstreamAborted || res.destroyed || res.writableEnded) return;
      upstreamTokensWritten += 1;
      res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `tok-${upstreamTokensWritten} ` } }] })}\n\n`);
    };
    emitToken();
    upstreamTimer = setInterval(emitToken, 15);
  });

  const tracker = new StreamDisconnectAbortTracker();
  const cancelCalls: Array<{ slotId: string; reason: string }> = [];
  let proxyResultResolve!: (result: ForwardSseResult) => void;
  const proxyResultPromise = new Promise<ForwardSseResult>((resolve) => {
    proxyResultResolve = resolve;
  });

  const upstreamPort = await listen(upstreamServer);

  const proxyServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    void forwardSseWithDisconnectAbort(
      req,
      res,
      {
        url: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`,
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ model: "local-test", stream: true }),
      },
      {
        slotId: "slot-eof-test",
        tracker,
        onCancel: async (event) => {
          cancelCalls.push({ slotId: event.slotId, reason: event.reason });
        },
      },
    ).then(proxyResultResolve);
  });

  const proxyPort = await listen(proxyServer);

  try {
    let clientDestroyedAtMs = 0;

    // Open a real HTTP client socket, wait for first SSE chunk, then abruptly destroy socket (EOF/RST).
    await new Promise<void>((resolve, reject) => {
      const clientReq = httpRequest(
        {
          host: "127.0.0.1",
          port: proxyPort,
          path: "/v1/chat/completions",
          method: "POST",
          headers: { "content-type": "application/json" },
        },
        (clientRes) => {
          clientRes.once("data", (chunk: Buffer) => {
            assert.match(chunk.toString("utf8"), /tok-1/u);
            assert.equal(tracker.activeSlots, 1, "slot must be active during streaming");
            clientDestroyedAtMs = performance.now();
            clientRes.destroy();
            clientReq.destroy();
            resolve();
          });
        },
      );
      clientReq.on("error", () => {
        // Expected when client destroys the socket mid-stream.
      });
      clientReq.end(JSON.stringify({ stream: true }));
      setTimeout(() => reject(new Error("Timed out waiting for first SSE chunk")), 3_000).unref();
    });

    const [proxyResult] = await Promise.all([proxyResultPromise, upstreamAbortPromise]);
    const totalPropagationMs = Math.max(0, (upstreamAbortedAtMs ?? performance.now()) - clientDestroyedAtMs);

    assert.equal(proxyResult.outcome, "client-disconnected");
    assert.equal(proxyResult.slotId, "slot-eof-test");
    assert.equal(upstreamAborted, true, "upstream generation server must observe disconnect abort");
    assert.equal(cancelCalls.length, 1, "explicit backend onCancel callback must fire exactly once");
    assert.equal(cancelCalls[0]?.slotId, "slot-eof-test");
    assert.equal(tracker.activeSlots, 0, "active slot must be released with zero leaks");
    assert.ok(
      totalPropagationMs < DISCONNECT_ABORT_BUDGET_MS,
      `Expected upstream abort propagation < ${DISCONNECT_ABORT_BUDGET_MS}ms, got ${totalPropagationMs.toFixed(1)}ms`,
    );
    assert.ok(
      proxyResult.abortLatencyMs !== null && proxyResult.abortLatencyMs < DISCONNECT_ABORT_BUDGET_MS,
      `Expected abortLatencyMs < ${DISCONNECT_ABORT_BUDGET_MS}ms, got ${proxyResult.abortLatencyMs}`,
    );

    // Ensure upstream stays stopped and stops generating further tokens after abort.
    const tokensAtAbort = upstreamTokensWritten;
    await new Promise((resolve) => setTimeout(resolve, 60));
    assert.equal(upstreamTokensWritten, tokensAtAbort, "upstream must not continue generating after EOF");
  } finally {
    if (upstreamTimer) clearInterval(upstreamTimer);
    await closeServer(proxyServer);
    await closeServer(upstreamServer);
  }
});

test("normal SSE completion delivers all chunks without invoking disconnect cancel and releases slot cleanly", async () => {
  const upstreamServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write('data: {"choices":[{"delta":{"content":"hello "}}]}\n\n');
    res.write('data: {"choices":[{"delta":{"content":"world"}}]}\n\n');
    res.write("data: [DONE]\n\n");
    res.end();
  });

  const tracker = new StreamDisconnectAbortTracker();
  let cancelCount = 0;
  let proxyResultResolve!: (result: ForwardSseResult) => void;
  const proxyResultPromise = new Promise<ForwardSseResult>((resolve) => {
    proxyResultResolve = resolve;
  });

  const upstreamPort = await listen(upstreamServer);
  const proxyServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    void forwardSseWithDisconnectAbort(
      req,
      res,
      { url: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`, method: "POST" },
      {
        slotId: "slot-normal-finish",
        tracker,
        onCancel: () => {
          cancelCount += 1;
        },
      },
    ).then(proxyResultResolve);
  });
  const proxyPort = await listen(proxyServer);

  try {
    const response = await fetch(`http://127.0.0.1:${proxyPort}/v1/chat/completions`, { method: "POST" });
    const text = await response.text();
    const proxyResult = await proxyResultPromise;

    assert.equal(response.status, 200);
    assert.match(text, /hello /u);
    assert.match(text, /\[DONE\]/u);
    assert.equal(proxyResult.outcome, "completed");
    assert.equal(proxyResult.abortLatencyMs, null);
    assert.equal(cancelCount, 0, "normal completion must never trigger disconnect cancellation");
    assert.equal(tracker.activeSlots, 0, "slot must be released after normal completion");
  } finally {
    await closeServer(proxyServer);
    await closeServer(upstreamServer);
  }
});

test("rejected onCancel callback is contained without crashing and still reclaims active slot", async () => {
  const upstreamServer = createServer((_req: IncomingMessage, res: ServerResponse) => {
    res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
    res.write('data: {"choices":[{"delta":{"content":"chunk-1"}}]}\n\n');
  });

  const tracker = new StreamDisconnectAbortTracker();
  let proxyResultResolve!: (result: ForwardSseResult) => void;
  const proxyResultPromise = new Promise<ForwardSseResult>((resolve) => {
    proxyResultResolve = resolve;
  });

  const upstreamPort = await listen(upstreamServer);
  const proxyServer = createServer((req: IncomingMessage, res: ServerResponse) => {
    void forwardSseWithDisconnectAbort(
      req,
      res,
      { url: `http://127.0.0.1:${upstreamPort}/v1/chat/completions`, method: "POST" },
      {
        slotId: "slot-cancel-error",
        tracker,
        onCancel: async () => {
          throw new Error("Simulated backend 404 already exited");
        },
      },
    ).then(proxyResultResolve);
  });
  const proxyPort = await listen(proxyServer);

  try {
    await new Promise<void>((resolve) => {
      const clientReq = httpRequest(
        { host: "127.0.0.1", port: proxyPort, path: "/", method: "POST" },
        (clientRes) => {
          clientRes.once("data", () => {
            clientRes.destroy();
            clientReq.destroy();
            resolve();
          });
        },
      );
      clientReq.on("error", () => {});
      clientReq.end();
    });

    const result = await proxyResultPromise;
    assert.equal(result.outcome, "client-disconnected");
    assert.equal(tracker.activeSlots, 0);
  } finally {
    await closeServer(proxyServer);
    await closeServer(upstreamServer);
  }
});
