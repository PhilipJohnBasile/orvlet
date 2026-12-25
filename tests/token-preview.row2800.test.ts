// Run with: node --import tsx --test tests/token-preview.row2800.test.ts
// Row 2800 (specs/train-token-preview-row2800.md): request and result schemas for the training token preview.
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { previewTokens } from "../packages/desktop/src/main/training/tokenPreview.ts";
import { startTrainingProcess, type StartTrainingProcess } from "../packages/desktop/src/main/training/trainingProcess.ts";
import { describeTokenPreview, previewTokensRequestSchema, tokenPreviewSchema, trainingRequestSchema } from "../packages/shared/src/train-and-export/index.ts";

const request = { op: "previewTokens", model: "m", datasetPath: "/data/train.jsonl", maxSequenceLength: 512, maskPrompt: true, sequencePacking: false, batchSize: 4 };
const result = {
  maskMode: "assistant-only", maxSequenceLength: 512, samples: 2, totalTokens: 60, keptTokens: 60, trainedTokens: 30, droppedTokens: 0,
  truncatedSamples: 0, samplesWithoutTrainedTokens: 0, longestSampleTokens: 40, packedSequences: null, rowsOmitted: 0, views: [],
  rows: [{ index: 0, tokens: 40, promptTokens: 20, trainedTokens: 20, keptTokens: 40, droppedTokens: 0, truncated: false, noTrainedTokens: false, trainedSpans: [[20, 40]] }],
};

test("the request admits exactly one dataset source and bounded settings", () => {
  assert.ok(previewTokensRequestSchema.safeParse(request).success);
  assert.ok(trainingRequestSchema.safeParse(request).success);
  assert.ok(!trainingRequestSchema.safeParse({ ...request, datasetPath: undefined }).success, "no dataset");
  assert.ok(!trainingRequestSchema.safeParse({ ...request, preparedDatasetId: "11111111-1111-4111-8111-111111111111" }).success, "two datasets");
  assert.ok(!previewTokensRequestSchema.safeParse({ ...request, maxSequenceLength: 8 }).success);
  assert.ok(!previewTokensRequestSchema.safeParse({ ...request, datasetPath: "relative.jsonl" }).success);
  assert.ok(!previewTokensRequestSchema.safeParse({ ...request, extra: 1 }).success);
});

test("the result schema accepts the worker's shape and rejects unknown or negative fields", () => {
  const parsed = tokenPreviewSchema.parse(result);
  assert.equal(parsed.rows[0]!.trainedSpans[0]![0], 20);
  assert.ok(!tokenPreviewSchema.safeParse({ ...result, trainedTokens: -1 }).success);
  assert.ok(!tokenPreviewSchema.safeParse({ ...result, secret: "x" }).success);
  assert.ok(!tokenPreviewSchema.safeParse({ ...result, maskMode: "some" }).success);
  assert.match(describeTokenPreview(parsed), /^30 of 60 kept tokens are trained on \(50%, assistant answer only\)\.$/u);
});

const worker = join(dirname(fileURLToPath(import.meta.url)), "../packages/desktop/native/train-worker/orvlet_train.py");
const rows = [{ messages: [{ role: "user", content: "Hi" }, { role: "assistant", content: "Hello there!" }] }].map((row) => JSON.stringify(row)).join("\n") + "\n";
const input = { modelPath: "/models/m", rows, request: previewTokensRequestSchema.parse(request) };

test("Main hands the helper the rows and settings, validates its result and removes the temp files", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-token-preview-"));
  try {
    let seen: { args: readonly string[]; request: Record<string, unknown>; rows: string } | undefined;
    const fake: StartTrainingProcess = (options) => {
      const exited = (async () => {
        const body = JSON.parse(await readFile(options.args.at(-1)!, "utf8")) as Record<string, unknown>;
        seen = { args: options.args, request: body, rows: await readFile(String(body.dataPath), "utf8") };
        await writeFile(String(body.resultPath), JSON.stringify(result));
        return { code: 0, signal: null };
      })();
      return { pid: 1, send() {}, exited, stop: async () => ({ code: 0, signal: null }) } as never;
    };
    const preview = await previewTokens({ startProcess: fake, workerScript: worker, env: {}, root }, "/usr/bin/python3", input);
    assert.equal(preview.trainedTokens, 30);
    assert.match(seen!.args.at(-2)!, /orvlet_token_preview\.py$/u);
    assert.equal(seen!.request.maxSequenceLength, 512);
    assert.equal(seen!.request.maskPrompt, true);
    assert.equal(seen!.rows, rows);
    assert.deepEqual((await readdir(root)).filter((name) => name !== "worker.log"), []);
    const bad: StartTrainingProcess = (options) => ({ pid: 1, send() {}, stop: async () => ({ code: 1, signal: null }), exited: (async () => {
      const body = JSON.parse(await readFile(options.args.at(-1)!, "utf8")) as { resultPath: string };
      await writeFile(body.resultPath, JSON.stringify({ ...result, trainedTokens: -5 }));
      return { code: 0, signal: null };
    })() }) as never;
    await assert.rejects(previewTokens({ startProcess: bad, workerScript: worker, env: {}, root }, "/usr/bin/python3", input));
    const failing: StartTrainingProcess = (options) => ({ pid: 1, send() {}, stop: async () => ({ code: 1, signal: null }), exited: (async () => {
      options.onLine?.(JSON.stringify({ event: "error", message: "Prompt masking not supported for text dataset." }));
      return { code: 1, signal: null };
    })() }) as never;
    await assert.rejects(previewTokens({ startProcess: failing, workerScript: worker, env: {}, root }, "/usr/bin/python3", input), /Prompt masking not supported/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});

const tokenizerModel =
  process.env.ORVLET_TOKENIZER_MODEL ||
  (process.env.ORVLET_LOCAL_MODELS_DIR ? join(process.env.ORVLET_LOCAL_MODELS_DIR, "mlx-community--Qwen3-0.6B-bf16") : "");
test("the real helper through the real supervised process tokenizes with the Qwen3 tokenizer", { skip: !tokenizerModel || !existsSync(join(tokenizerModel, "tokenizer.json")) || !existsSync("/opt/anaconda3/bin/python3") }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-token-preview-real-"));
  try {
    const preview = await previewTokens(
      { startProcess: startTrainingProcess, workerScript: worker, env: process.env, root },
      "/opt/anaconda3/bin/python3",
      { modelPath: tokenizerModel, rows, request: previewTokensRequestSchema.parse({ ...request, maxSequenceLength: 64, sequencePacking: true, batchSize: 1 }) },
    );
    assert.equal(preview.samples, 1);
    assert.equal(preview.maskMode, "assistant-only");
    assert.equal(preview.packedSequences, 1);
    assert.ok(preview.trainedTokens > 0 && preview.trainedTokens < preview.totalTokens);
    assert.match(preview.views[0]!.tokens.filter((token) => token.trained).map((token) => token.text).join(""), /Hello there!/u);
  } finally { await rm(root, { recursive: true, force: true }); }
});
