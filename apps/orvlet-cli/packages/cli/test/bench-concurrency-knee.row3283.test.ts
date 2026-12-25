// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/bench-concurrency-knee.row3283.test.ts
// Ledger row 3283: CLI `orvlet bench --concurrency-knee` integration test against a real local
// OpenAI SSE mock server proving 1/2/4/8 sweep, knee detection, secret hygiene, and JSON receipt.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { concurrencyKneeReceiptSchema } from "@orvlet/shared/concurrency-knee";
import { runBenchCommand } from "../src/bench-command.js";

async function startCliSseServer(secretToken: string) {
  let inFlight = 0;
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      if (req.headers.authorization !== `Bearer ${secretToken}`) {
        res.statusCode = 401;
        res.end(JSON.stringify({ error: "missing bearer token" }));
        return;
      }
      if (req.url === "/v1/models") {
        res.setHeader("content-type", "application/json");
        res.end(JSON.stringify({ data: [{ id: "basalt-blackwell-70b" }] }));
        return;
      }
      if (req.url === "/v1/chat/completions") {
        inFlight += 1;
        const active = inFlight;
        const delayMs = active <= 2 ? 6 : 26;
        res.writeHead(200, { "content-type": "text/event-stream; charset=utf-8" });
        let done = false;
        const release = () => {
          if (done) return;
          done = true;
          inFlight = Math.max(0, inFlight - 1);
        };
        res.once("close", release);
        void (async () => {
          try {
            await new Promise((r) => setTimeout(r, delayMs));
            for (let i = 0; i < 8; i += 1) {
              if (res.destroyed || res.writableEnded) return;
              res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "ok " } }] })}\n\n`);
              if (i + 1 < 8) await new Promise((r) => setTimeout(r, delayMs));
            }
            res.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 32, completion_tokens: 8 } })}\n\n`);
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
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  };
}

test("orvlet bench --concurrency-knee sweeps 1,2,4,8 streams, writes JSON receipt, and never leaks bearer key", async () => {
  const secret = "basalt-lan-secret-XYZ987";
  const server = await startCliSseServer(secret);
  const workdir = await mkdtemp(join(tmpdir(), "orvlet-knee-cli-"));
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on("data", (chunk: Buffer) => out.push(chunk.toString("utf8")));
  stderr.on("data", (chunk: Buffer) => err.push(chunk.toString("utf8")));

  try {
    const code = await runBenchCommand({
      argv: [
        "--concurrency-knee",
        "--url",
        server.baseUrl,
        "--model",
        "basalt-blackwell-70b",
        "--levels",
        "1,2,4,8",
        "--prompt-tokens",
        "64",
        "--max-tokens",
        "8",
        "--key-env",
        "BASALT_KEY",
        "--output",
        "knee-receipt.json",
      ],
      stdout,
      stderr,
      env: { BASALT_KEY: secret },
      cwd: workdir,
    });

    assert.equal(code, 0, err.join(""));
    const receiptText = await readFile(join(workdir, "knee-receipt.json"), "utf8");
    const receipt = concurrencyKneeReceiptSchema.parse(JSON.parse(receiptText));
    assert.equal(receipt.model, "basalt-blackwell-70b");
    assert.deepEqual(receipt.requestedLevels, [1, 2, 4, 8]);
    assert.equal(receipt.levels.length, 4);
    assert.ok(receipt.knee.kneeConcurrency !== null);
    assert.match(out.join(""), /Orvlet Concurrency-Knee Load Profile/u);
    assert.match(out.join(""), /Saturation knee/u);

    // Bearer secret must never appear in receipt, stdout, or stderr.
    for (const text of [receiptText, out.join(""), err.join("")]) {
      assert.equal(text.includes(secret), false, "bearer key leaked into CLI output or receipt");
    }
  } finally {
    await server.close();
    await rm(workdir, { recursive: true, force: true });
  }
});

test("orvlet bench --concurrency-knee returns exit code 2 on missing/invalid args or public URLs", async () => {
  const run = async (argv: string[]) => {
    const stderr = new PassThrough();
    const err: string[] = [];
    stderr.on("data", (chunk: Buffer) => err.push(chunk.toString("utf8")));
    const code = await runBenchCommand({
      argv,
      stdout: new PassThrough(),
      stderr,
      env: {},
      cwd: tmpdir(),
    });
    return { code, err: err.join("") };
  };

  assert.equal((await run(["--concurrency-knee"])).code, 2);
  assert.equal((await run(["--concurrency-knee", "--url", "http://127.0.0.1:8080/v1", "--levels", "0"])).code, 2);
  const publicUrl = await run(["--concurrency-knee", "--url", "https://api.openai.com/v1"]);
  assert.equal(publicUrl.code, 2);
  assert.match(publicUrl.err, /local or LAN servers only/u);
});
