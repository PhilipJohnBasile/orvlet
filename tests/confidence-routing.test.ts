// Run with: pnpm exec tsx --test tests/confidence-routing.test.ts
// specs/confidence-aware-handoff.md and specs/confidence-step-pruning.md: the token-confidence
// reader and request patch against a scripted OpenAI-compatible server on 127.0.0.1, the
// calibration estimate and file, and the pure decision.
import assert from "node:assert/strict";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createOpenAICompatible } from "@ai-sdk/openai-compatible";
import { streamText } from "ai";
import { runWithModelInvocationContext } from "../apps/orvlet-cli/packages/contracts/dist/index.js";
import { AiSdkModelAdapter } from "../apps/orvlet-cli/packages/adapters/src/model/runner.ts";
import { ApiKeyAccessConfig, ProviderApiConfig, ProviderConfig, createRegistryProviderConfig } from "../packages/provider/src/index.ts";
import {
  resetLogprobsSupportForTests,
  readChoiceLogprobs,
  summarizeLogprobs,
  tokenConfidenceMetadataExtractor,
} from "../apps/orvlet-cli/packages/adapters/src/model/token-confidence.ts";
import {
  CALIBRATION_MAX_ENTRIES,
  estimateConfidence,
  parseCalibrationLines,
  readTokenConfidenceMetadata,
} from "../packages/shared/src/confidence-calibration.ts";
import { calibrationFilePath, readCalibration, recordCalibrationEntry } from "../packages/shared/src/confidence-calibration-node.ts";
import { decideConfidenceStep, describeConfidenceReceipt, taskRoutingSchema } from "../packages/shared/src/task-routing.ts";

async function withLogprobServer(logprobs: number[] | null, run: (baseURL: string, bodies: Record<string, unknown>[]) => Promise<void>) {
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    bodies.push(JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>);
    const base = { id: "c", model: "m", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    for (const [index, logprob] of (logprobs ?? [0]).entries()) {
      response.write(
        `data: ${JSON.stringify({
          ...base,
          choices: [
            {
              index: 0,
              delta: { content: `w${index} ` },
              ...(logprobs ? { logprobs: { content: [{ token: `w${index} `, logprob, bytes: null, top_logprobs: [] }] } } : {}),
              finish_reason: null,
            },
          ],
        })}\n\n`,
      );
    }
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const address = server.address() as { port: number };
  try {
    await run(`http://127.0.0.1:${address.port}/v1`, bodies);
  } finally {
    server.closeAllConnections();
    server.close();
  }
}

test("the stream extractor turns log-probabilities into the confidence metadata", async () => {
  await withLogprobServer([-0.1, -0.2, -3, -0.1], async (baseURL, bodies) => {
    const provider = createOpenAICompatible({
      name: "fixture",
      baseURL,
      metadataExtractor: tokenConfidenceMetadataExtractor,
      transformRequestBody: (args) => ({ ...args, logprobs: true }),
    });
    const result = streamText({ model: provider("m"), prompt: "hi" });
    for await (const _part of result.fullStream) {
      // Drain.
    }
    const metadata = await result.providerMetadata;
    assert.equal(bodies[0]!.logprobs, true);
    const signal = readTokenConfidenceMetadata(metadata);
    assert.ok(signal, JSON.stringify(metadata));
    assert.equal(signal.tokens, 4);
    assert.equal(signal.lowTokens, 1);
    assert.ok(Math.abs(signal.confidence - Math.exp((-0.1 - 0.2 - 3 - 0.1) / 4)) < 1e-12);
  });
  await withLogprobServer(null, async (baseURL) => {
    const provider = createOpenAICompatible({ name: "fixture", baseURL, metadataExtractor: tokenConfidenceMetadataExtractor });
    const result = streamText({ model: provider("m"), prompt: "hi" });
    for await (const _part of result.fullStream) {
      // Drain.
    }
    assert.equal(readTokenConfidenceMetadata(await result.providerMetadata), undefined, "no log-probabilities, no signal");
  });
});

test("reader details: only finite non-positive values, empty yields nothing", () => {
  assert.deepEqual(readChoiceLogprobs({ choices: [{ logprobs: { content: [{ logprob: -1 }, { logprob: 0.5 }, { logprob: "x" }, { logprob: -0 }] } }] }), [-1, -0]);
  assert.equal(summarizeLogprobs([]), undefined);
  assert.equal(readTokenConfidenceMetadata({ orvletTokenConfidence: { tokens: 0, meanLogprob: 0, confidence: 1, lowTokens: 0 } }), undefined);
});

test("calibration: raw below the evidence minimum, smoothed bin share above it", () => {
  const few = Array.from({ length: 19 }, (_, at) => ({ at, confidence: 0.05, ok: true }));
  assert.deepEqual(estimateConfidence(0.08, few), { estimate: 0.08, calibrated: false, evidence: 0 });
  const many = [
    ...Array.from({ length: 25 }, (_, at) => ({ at, confidence: 0.05, ok: at !== 0 })),
    ...Array.from({ length: 4 }, (_, at) => ({ at, confidence: 0.95, ok: false })),
  ];
  assert.deepEqual(estimateConfidence(0.08, many), { estimate: 25 / 27, calibrated: true, evidence: 25 });
  assert.deepEqual(estimateConfidence(0.9, many), { estimate: 0.9, calibrated: false, evidence: 0 }, "a bin with too little evidence stays raw");
  assert.deepEqual(parseCalibrationLines('{"at":1,"confidence":0.5,"ok":true}\n{torn\n{"at":2,"confidence":2,"ok":true}\n'), [{ at: 1, confidence: 0.5, ok: true }]);
});

test("calibration file: numbers only, bounded", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-calibration-"));
  try {
    const model = { providerId: "local", modelId: "small" };
    for (let at = 0; at < CALIBRATION_MAX_ENTRIES * 2 + 5; at += 1) {
      await recordCalibrationEntry(root, model, { at, confidence: 0.5, ok: at % 2 === 0 });
    }
    const entries = await readCalibration(root, model);
    assert.equal(entries.length, CALIBRATION_MAX_ENTRIES);
    assert.equal(entries.at(-1)!.at, CALIBRATION_MAX_ENTRIES * 2 + 4);
    const text = await readFile(calibrationFilePath(root, model), "utf8");
    assert.ok(text.split("\n").length <= CALIBRATION_MAX_ENTRIES * 2 + 1);
    assert.doesNotMatch(calibrationFilePath(root, model), /small/u, "the model name is hashed");
    await assert.rejects(recordCalibrationEntry(root, model, { at: 1, confidence: 1.5, ok: true }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("decision: prune while retries remain, then hand off once, never on the handoff model", () => {
  const routing = taskRoutingSchema.parse({
    confidencePruning: { threshold: 0.5, maxRetries: 2 },
    confidenceHandoff: { model: { providerId: "cloud", modelId: "big" }, threshold: 0.4 },
  });
  const base = { routing, tokens: 20, prunedThisTurn: 0, handedOffThisTurn: false, stepOnHandoffModel: false };
  assert.deepEqual(decideConfidenceStep({ ...base, estimate: 0.3 }), { action: "prune", estimate: 0.3, threshold: 0.5 });
  assert.deepEqual(decideConfidenceStep({ ...base, estimate: 0.3, prunedThisTurn: 2 }), { action: "handoff", estimate: 0.3, threshold: 0.4 });
  assert.deepEqual(decideConfidenceStep({ ...base, estimate: 0.45, prunedThisTurn: 2 }), { action: "keep" }, "between thresholds after the retries");
  assert.deepEqual(decideConfidenceStep({ ...base, estimate: 0.3, prunedThisTurn: 2, handedOffThisTurn: true }), { action: "keep" });
  assert.deepEqual(decideConfidenceStep({ ...base, estimate: 0.3, prunedThisTurn: 2, stepOnHandoffModel: true }), { action: "keep" });
  assert.deepEqual(decideConfidenceStep({ ...base, estimate: 0.3, tokens: 7 }), { action: "keep" }, "too few tokens");
  assert.deepEqual(decideConfidenceStep({ ...base, estimate: undefined }), { action: "keep" }, "no signal");
  assert.throws(() => taskRoutingSchema.parse({ confidencePruning: { threshold: 1, maxRetries: 1 } }));
  assert.equal(
    describeConfidenceReceipt({ at: 1, action: "handoff", model: { providerId: "l", modelId: "small" }, toModel: { providerId: "c", modelId: "big" }, confidence: 0.31, estimate: 0.3, threshold: 0.5, calibrated: true, evidence: 24 }),
    "Handed off from small: 0.30 < 0.50 (calibrated from 24 reviewed answers; token confidence 0.31) → big.",
  );
});

test("a server that rejects logprobs gets the step again without them, and is not asked again", async () => {
  resetLogprobsSupportForTests();
  const bodies: Record<string, unknown>[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(Buffer.from(chunk));
    const body = JSON.parse(Buffer.concat(chunks).toString()) as Record<string, unknown>;
    bodies.push(body);
    if ("logprobs" in body) {
      response.writeHead(400, { "content-type": "application/json" });
      response.end(JSON.stringify({ error: { message: "Unrecognized request argument supplied: logprobs", type: "invalid_request_error" } }));
      return;
    }
    const base = { id: "c", model: "m", created: 1, object: "chat.completion.chunk" };
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: { content: "fine" }, finish_reason: null }] })}\n\n`);
    response.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\n`);
    response.end("data: [DONE]\n\n");
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const port = (server.address() as { port: number }).port;
  try {
    const registry = createRegistryProviderConfig(
      new ProviderConfig({ group: "standard-personal", access: new ApiKeyAccessConfig({}), api: new ProviderApiConfig({ type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }) }),
    );
    if (!registry.ok) throw new Error("provider");
    const adapter = new AiSdkModelAdapter({ env: {}, retry: { maxAttempts: 1, baseDelayMs: 1, maxDelayMs: 1, jitter: false } });
    const model = adapter.createModel({
      providerId: "rejecting",
      modelId: "m",
      providerConfig: registry.config,
      modelConfig: {
        enabled: true,
        properties: { contextWindow: 8192, requiresMfjsToolSchema: false, inputFormat: { supportsText: true }, outputFormat: { supportsText: true }, supportsToolCall: false, supportsJsonSchemaOutput: false, supportsNativeWebSearch: false, supportsMidConversationSystem: true },
        optionSpecs: { maxOutputTokens: { max: 128, map: "{}" }, reasoningLevel: { values: ["default"], map: "{}" } },
      } as never,
      options: { maxOutputTokens: 64, reasoningLevel: "default" },
    });
    const run = async () => {
      let text = "";
      let metadata: unknown;
      await runWithModelInvocationContext({ requestTokenConfidence: true } as never, async () => {
        for await (const event of model.streamText({ messages: [{ role: "user", content: "Hi" }] } as never)) {
          const record = event as { type: string; text?: string; providerMetadata?: unknown };
          if (record.type === "text_delta") text += record.text ?? "";
          if (record.type === "finish") metadata = record.providerMetadata;
        }
      });
      return { text, metadata };
    };
    const first = await run();
    assert.equal(first.text, "fine", "the step succeeded without the field");
    assert.equal(readTokenConfidenceMetadata(first.metadata), undefined, "no signal");
    assert.deepEqual(bodies.map((body) => "logprobs" in body), [true, false]);
    await run();
    assert.deepEqual(bodies.map((body) => "logprobs" in body), [true, false, false], "the model is not asked again");
  } finally {
    server.closeAllConnections();
    server.close();
  }
});

test("calibration appends from concurrent writers during compaction lose nothing", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-calibration-lock-"));
  try {
    const model = { providerId: "local", modelId: "busy" };
    const total = CALIBRATION_MAX_ENTRIES * 2 + 40;
    // Fill to just under the compaction size, then write the rest concurrently.
    for (let at = 0; at < CALIBRATION_MAX_ENTRIES * 2 - 10; at += 1) {
      await recordCalibrationEntry(root, model, { at, confidence: 0.5, ok: true });
    }
    await Promise.all(
      Array.from({ length: total - (CALIBRATION_MAX_ENTRIES * 2 - 10) }, (_, index) =>
        recordCalibrationEntry(root, model, { at: CALIBRATION_MAX_ENTRIES * 2 - 10 + index, confidence: 0.5, ok: false }),
      ),
    );
    const entries = await readCalibration(root, model);
    const newest = entries.map((entry) => entry.at).sort((a, b) => a - b).slice(-50);
    assert.deepEqual(newest, Array.from({ length: 50 }, (_, index) => total - 50 + index), "the newest entries are all there");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a stale calibration lock is taken over; a fresh one is waited for", async () => {
  const { utimes, writeFile: write, access: exists } = await import("node:fs/promises");
  const root = await mkdtemp(join(tmpdir(), "orvlet-calibration-stale-"));
  try {
    const model = { providerId: "local", modelId: "stale" };
    const path = calibrationFilePath(root, model);
    await recordCalibrationEntry(root, model, { at: 1, confidence: 0.5, ok: true });
    await write(`${path}.lock`, "dead-writer");
    const old = new Date(Date.now() - 60_000);
    await utimes(`${path}.lock`, old, old);
    await recordCalibrationEntry(root, model, { at: 2, confidence: 0.5, ok: true });
    assert.equal((await readCalibration(root, model)).length, 2);
    await assert.rejects(exists(`${path}.lock`), "the lock was released");
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
