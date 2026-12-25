// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test packages/services/test/concurrencyKneeRunner.row3283.test.ts
// Ledger row 3283 (specs/roofline-and-concurrency-bench.md): real local loopback OpenAI SSE server
// integration test proving 1/2/4/8 sweep, p50/p95 TTFT, ITL, saturation knee detection, and receipt.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import test from "node:test";
import { concurrencyKneeReceiptSchema } from "@orvlet/shared/concurrency-knee";
import { runConcurrencyKneeBenchmark } from "../src/bench/concurrencyKneeRunner.js";

/**
 * Real loopback OpenAI-compatible SSE server whose TTFT and ITL degrade sharply once active
 * concurrent streams exceed `linearCapacity` (simulating GPU/KV bandwidth contention).
 */
async function startMockContentionServer(options: {
  readonly linearCapacity: number;
  readonly baseTtftMs: number;
  readonly baseItlMs: number;
  readonly tokensPerStream: number;
  readonly bearerToken?: string;
}) {
  let inFlight = 0;
  let maxInFlight = 0;
  const observedLevels = new Set<number>();

  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (options.bearerToken && req.headers.authorization !== `Bearer ${options.bearerToken}`) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "unauthorized" }));
        return;
      }
      if (req.url === "/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "embed-mini" }, { id: "qwen3-local-8b" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        observedLevels.add(inFlight);
        const concurrencyAtStart = inFlight;

        // Up to linearCapacity streams run at base ITL; above it, ITL spikes >2.8x per contention factor.
        const contentionFactor =
          concurrencyAtStart <= options.linearCapacity
            ? 1
            : 2.8 * (concurrencyAtStart / options.linearCapacity);
        const ttftMs = Math.round(options.baseTtftMs * contentionFactor);
        const itlMs = Math.round(options.baseItlMs * contentionFactor);

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
        });

        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          inFlight = Math.max(0, inFlight - 1);
        };
        res.once("close", release);

        void (async () => {
          try {
            await new Promise((resolve) => setTimeout(resolve, ttftMs));
            for (let i = 0; i < options.tokensPerStream; i += 1) {
              if (res.destroyed || res.writableEnded) return;
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: `t${i} ` } }] })}\n\n`);
              if (i + 1 < options.tokensPerStream) {
                await new Promise((resolve) => setTimeout(resolve, itlMs));
              }
            }
            res.write(
              `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 64, completion_tokens: options.tokensPerStream } })}\n\n`,
            );
            res.write("data: [DONE]\n\n");
            res.end();
          } finally {
            release();
          }
        })();
        return;
      }
      res.statusCode = 404;
      res.end();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    getMaxInFlight: () => maxInFlight,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("sweeps 1, 2, 4, 8 concurrent streams against local SSE server, computes p50/p95 TTFT & ITL, and detects knee", async () => {
  const server = await startMockContentionServer({
    linearCapacity: 2,
    baseTtftMs: 12,
    baseItlMs: 8,
    tokensPerStream: 8,
  });
  try {
    const receipt = await runConcurrencyKneeBenchmark({
      baseUrl: server.baseUrl,
      levels: [1, 2, 4, 8],
      promptTokens: 64,
      maxTokens: 8,
    });

    // Validates structured JSON receipt schema.
    const parsed = concurrencyKneeReceiptSchema.parse(receipt);
    assert.equal(parsed.object, "orvlet.benchConcurrencyKnee");
    assert.equal(parsed.model, "qwen3-local-8b", "should auto-select first chat model skipping embed-mini");
    assert.deepEqual(parsed.levels.map((l) => l.concurrency), [1, 2, 4, 8]);
    assert.ok(server.getMaxInFlight() >= 4, `expected true concurrent streams, maxInFlight=${server.getMaxInFlight()}`);

    for (const level of parsed.levels) {
      assert.equal(level.completedStreams, level.concurrency);
      assert.equal(level.failedStreams, 0);
      assert.ok(level.ttftP50Ms !== null && level.ttftP50Ms > 0);
      assert.ok(level.ttftP95Ms !== null && level.ttftP95Ms >= level.ttftP50Ms);
      assert.ok(level.meanItlMs !== null && level.meanItlMs > 0);
      assert.ok(level.itlP95Ms !== null && level.itlP95Ms >= (level.itlP50Ms ?? 0));
      assert.ok(level.aggregateTokensPerSecond > 0);
    }

    // Saturation knee should land at concurrency 2 (before ITL spikes at concurrency 4).
    assert.equal(parsed.knee.kneeConcurrency, 2);
    assert.equal(parsed.knee.saturatedAtConcurrency, 4);
    assert.ok(parsed.knee.reason === "itl-spike" || parsed.knee.reason === "throughput-plateau");
    assert.equal(parsed.recommendations.recommendedParallelSlots, 2);
    assert.ok(parsed.recommendations.rationale.length >= 2);
  } finally {
    await server.close();
  }
});

test("rejects non-local/non-LAN public URLs cleanly before making any network request", async () => {
  let called = false;
  await assert.rejects(
    runConcurrencyKneeBenchmark({
      baseUrl: "https://api.example.com/v1",
      fetchImpl: (async () => {
        called = true;
        throw new Error("should not call fetch");
      }) as typeof fetch,
    }),
    /local or LAN servers only/u,
  );
  assert.equal(called, false);
});
