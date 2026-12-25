// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/bench-compare.row2128.test.ts
// Ledger row 2128: `orvlet bench compare` runs the same prompt on every other detected local engine
// and writes a Markdown report with prefill, decode and peak memory (specs/flint-model-library.md).
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { BENCH_ENGINE_CANDIDATES, compareEngines, measureOnce, runBenchCommand, sampleProcessTree, type BenchOptions } from "../src/bench-command.ts";

interface Fake {
  readonly origin: string;
  readonly requests: Array<{ url: string; authorization: string | undefined; body: Record<string, unknown> | undefined }>;
  close(): Promise<void>;
}

/** An OpenAI-compatible streaming server: `prefillMs` before the first token, then `tokens` tokens `decodeMs` apart. */
async function fakeEngine(options: { token?: string; prefillMs: number; decodeMs: number; tokens: number; usage?: boolean; models?: string[] }): Promise<Fake> {
  const requests: Fake["requests"] = [];
  const server = createServer((request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    request.on("data", (chunk: Buffer) => chunks.push(chunk));
    request.on("end", () => {
      const raw = Buffer.concat(chunks).toString("utf8");
      requests.push({ url: request.url ?? "", authorization: request.headers.authorization, body: raw ? (JSON.parse(raw) as Record<string, unknown>) : undefined });
      if (options.token && request.headers.authorization !== `Bearer ${options.token}`) {
        response.statusCode = 401;
        response.end(JSON.stringify({ error: "Invalid or missing bearer token" }));
        return;
      }
      if (request.url === "/v1/models") {
        response.setHeader("content-type", "application/json");
        response.end(JSON.stringify({ data: (options.models ?? ["tiny-chat"]).map((id) => ({ id })) }));
        return;
      }
      if (request.url === "/v1/chat/completions") {
        const body = JSON.parse(raw) as { max_tokens: number; messages: Array<{ content: string }> };
        response.setHeader("content-type", "text/event-stream");
        const count = Math.min(options.tokens, body.max_tokens);
        setTimeout(async () => {
          for (let index = 0; index < count; index += 1) {
            response.write(`data: ${JSON.stringify({ choices: [{ delta: { content: "word " } }] })}\n\n`);
            await new Promise((resolve) => setTimeout(resolve, options.decodeMs));
          }
          if (options.usage !== false) {
            response.write(`data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: Math.ceil(body.messages[0]!.content.length / 4), completion_tokens: count } })}\n\n`);
          }
          response.write("data: [DONE]\n\n");
          response.end();
        }, options.prefillMs);
        return;
      }
      response.statusCode = 404;
      response.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return { origin: `http://127.0.0.1:${port}`, requests, close: () => new Promise((resolve) => { server.closeAllConnections(); server.close(() => resolve()); }) };
}

const baseOptions = (overrides: Partial<BenchOptions> = {}): BenchOptions => ({
  promptTokens: 256,
  maxTokens: 24,
  runs: 2,
  models: new Map(),
  keyVariables: new Map(),
  env: {},
  ...overrides,
});

test("one run measures prefill, decode, token counts and the peak memory of the serving process tree", async () => {
  const engine = await fakeEngine({ prefillMs: 120, decodeMs: 15, tokens: 24 });
  try {
    const run = await measureOnce({ id: "fake", name: "Fake", baseUrl: `${engine.origin}/v1` }, "tiny-chat", baseOptions());
    assert.equal(run.estimated, false);
    assert.equal(run.outputTokens, 24);
    assert.ok(run.firstTextMs !== null && run.firstTextMs >= 110, `first text ${run.firstTextMs}`);
    assert.ok(run.decodeTokensPerSecond !== null && run.decodeTokensPerSecond > 20 && run.decodeTokensPerSecond < 90, `decode ${run.decodeTokensPerSecond}`);
    assert.ok(run.prefillTokensPerSecond !== null && run.prefillTokensPerSecond > 100);
    // The fake server runs in this process, so the sampler finds this test process by its listening port.
    assert.ok(run.peakMemoryBytes !== null && run.peakMemoryBytes > 20 * 1024 * 1024, `peak ${run.peakMemoryBytes}`);
    const chat = engine.requests.filter((request) => request.url === "/v1/chat/completions");
    assert.equal(chat[0]?.body?.stream, true);
    assert.equal(chat[0]?.body?.temperature, 0);
  } finally {
    await engine.close();
  }
});

test("every run uses a fresh prompt, and the same workload reaches every engine", async () => {
  const slow = await fakeEngine({ prefillMs: 150, decodeMs: 30, tokens: 24 });
  const fast = await fakeEngine({ prefillMs: 30, decodeMs: 5, tokens: 24, models: ["embed-small", "fast-chat"] });
  try {
    const results = await compareEngines(
      [
        { id: "slow", name: "Slow engine", baseUrl: `${slow.origin}/v1` },
        { id: "fast", name: "Fast engine", baseUrl: `${fast.origin}/v1` },
        { id: "absent", name: "Not running", baseUrl: "http://127.0.0.1:1/v1" },
      ],
      baseOptions(),
    );
    assert.deepEqual(results.map((entry) => [entry.candidate.id, entry.status, entry.model]), [["slow", "measured", "tiny-chat"], ["fast", "measured", "fast-chat"]]);
    const promptsOf = (fake: Fake) => fake.requests.filter((request) => request.url === "/v1/chat/completions").map((request) => (request.body!.messages as Array<{ content: string }>)[0]!.content);
    const slowPrompts = promptsOf(slow);
    assert.equal(slowPrompts.length, 3, "one warm-up and two measured runs");
    assert.equal(new Set(slowPrompts).size, 3, "a unique nonce keeps any engine from reusing a prefix");
    // Same words and instruction on both engines (only the nonce line differs).
    const strip = (prompt: string) => prompt.split("\n").slice(1).join("\n");
    assert.equal(strip(slowPrompts[1]!), strip(promptsOf(fast)[1]!));
    const [slowSummary, fastSummary] = results.map((entry) => entry.runs.map((run) => run.decodeTokensPerSecond!));
    assert.ok(Math.min(...fastSummary!) > Math.max(...slowSummary!), "the faster engine measures faster");
  } finally {
    await slow.close();
    await fast.close();
  }
});

test("an engine that needs a key is measured only with a named variable, and the key never reaches the report", async () => {
  const secret = "rec-secret-token-ABCDEF123456";
  const engine = await fakeEngine({ token: secret, prefillMs: 20, decodeMs: 5, tokens: 12 });
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const out: string[] = [];
  const err: string[] = [];
  stdout.on("data", (chunk: Buffer) => out.push(chunk.toString()));
  stderr.on("data", (chunk: Buffer) => err.push(chunk.toString()));
  const directory = await mkdtemp(join(tmpdir(), "bench-compare-"));
  try {
    const noKey = await compareEngines([{ id: "rec", name: "rec", baseUrl: `${engine.origin}/v1` }], baseOptions());
    assert.equal(noKey[0]?.status, "needs-key");
    assert.match(noKey[0]?.detail ?? "", /--key rec=/u);
    assert.ok(engine.requests.every((request) => request.authorization === undefined), "no credential is sent unless the user names one");

    const code = await runBenchCommand({
      argv: ["compare", "--engine", `rec=${engine.origin}/v1`, "--key", "rec=REC_TEST_KEY", "--prompt-tokens", "128", "--max-tokens", "12", "--runs", "2", "--output", "report.md"],
      stdout,
      stderr,
      env: { REC_TEST_KEY: secret },
      cwd: directory,
      candidates: [],
    });
    assert.equal(code, 0, err.join(""));
    const report = await readFile(join(directory, "report.md"), "utf8");
    assert.match(report, /\| rec \(127\.0\.0\.1:\d+\) \| tiny-chat \| [\d.]+ \| [\d.]+ \| \d+ \| [\d.]+ GiB \|/u);
    assert.match(report, /Prefill is prompt tokens divided by the time to the first streamed text/u);
    for (const text of [report, out.join(""), err.join("")]) assert.ok(!text.includes(secret), "the key is never printed or written");
    assert.ok(engine.requests.some((request) => request.authorization === `Bearer ${secret}`), "the named key was used for the engine");
  } finally {
    await engine.close();
    await rm(directory, { recursive: true, force: true });
  }
});

test("an engine that reports no usage is measured with estimated counts, and usage errors exit 2", async () => {
  const engine = await fakeEngine({ prefillMs: 20, decodeMs: 5, tokens: 12, usage: false });
  const stderr = new PassThrough();
  const err: string[] = [];
  stderr.on("data", (chunk: Buffer) => err.push(chunk.toString()));
  try {
    const results = await compareEngines([{ id: "plain", name: "Plain", baseUrl: `${engine.origin}/v1` }], baseOptions({ runs: 1 }));
    assert.equal(results[0]?.runs[0]?.estimated, true);
    const bad = async (argv: string[]) => runBenchCommand({ argv, stdout: new PassThrough(), stderr, env: {}, cwd: tmpdir(), candidates: [] });
    assert.equal(await bad(["compare", "--runs", "0"]), 2);
    assert.equal(await bad(["compare", "--engine", "remote=https://example.com/v1"]), 2, "only loopback servers are measured");
    assert.match(err.join(""), /only loopback servers/u);
    assert.equal(await bad(["frobnicate"]), 2);
  } finally {
    await engine.close();
  }
});

test("with nothing running the command says so and exits 1 without writing a file", async () => {
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  const err: string[] = [];
  stderr.on("data", (chunk: Buffer) => err.push(chunk.toString()));
  stdout.resume();
  const code = await runBenchCommand({
    argv: ["compare"],
    stdout,
    stderr,
    env: {},
    cwd: tmpdir(),
    candidates: BENCH_ENGINE_CANDIDATES,
    fetchImpl: (async () => { throw new Error("connection refused"); }) as typeof fetch,
  });
  assert.equal(code, 1);
  assert.match(err.join(""), /No local engine was measured/u);
});

test("the process-tree sampler returns null for a port nothing listens on", async () => {
  assert.equal(await sampleProcessTree(1), null);
});
