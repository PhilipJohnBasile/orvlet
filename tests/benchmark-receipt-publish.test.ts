// Publishing a benchmark receipt (specs/publishing.md, "Benchmark receipt"): the published files
// hold the receipt's numbers without its local path, and nothing is sent before an explicit
// publish; then exactly one gist request (fake `gh`) or one folder write happens.
import assert from "node:assert/strict";
import { chmod, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  benchmarkPublishFiles,
  benchmarkPublishSubject,
  benchmarkPublishTitle,
  publishableBenchmarkReceipt,
  publishableModelId,
} from "../packages/shared/src/benchmark-publication.ts";
import { scanPublishFiles } from "../packages/shared/src/publishing.ts";
import type { OrvletEngineBenchmarkReceipt } from "../packages/shared/src/orvlet-engine-runtime.ts";
import { createPublishingService } from "../packages/services/src/publishing/publishingService.ts";

const receipt: OrvletEngineBenchmarkReceipt = {
  object: "orvlet.benchmark",
  version: "1.4.0",
  createdAt: "2026-09-28T10:00:00Z",
  machine: { chip: "Apple M4 Max", memoryBytes: 64 * 1024 ** 3, osVersion: "27.0" },
  model: { id: "mlx-community/Qwen3-8B-4bit", format: "mlx", weightsBytes: 4.6 * 1024 ** 3, contextTokens: 32768, kvBits: 16, draftModel: null, draftTokens: null },
  settings: { promptTokens: 512, maxTokens: 128, runs: 3, temperature: 0, followUp: false },
  runs: [{ promptTokens: 512, cachedTokens: 0, outputTokens: 128, timeToFirstTokenMs: 40, promptTokensPerSecond: 9000, generationTokensPerSecond: 120, durationMs: 1100 }],
  summary: { medianTimeToFirstTokenMs: 40, medianPromptTokensPerSecond: 9000, medianGenerationTokensPerSecond: 120 },
  draftAcceptance: null,
  receiptPath: "/Users/someone/.orvlet/engine/benchmarks/2026-09-28.json",
};

const text = (file: { dataBase64: string }) => Buffer.from(file.dataBase64, "base64").toString("utf8");

test("the published files carry the numbers and settings, not the local path", () => {
  const files = benchmarkPublishFiles(receipt);
  assert.deepEqual(files.map((file) => file.path), ["benchmark.json", "benchmark.md"]);
  const json = JSON.parse(text(files[0]!));
  assert.equal(json.receiptPath, undefined);
  assert.deepEqual(json, JSON.parse(JSON.stringify(publishableBenchmarkReceipt(receipt))));
  assert.equal(json.summary.medianGenerationTokensPerSecond, 120);
  const markdown = text(files[1]!);
  assert.match(markdown, /^# Orvlet Engine benchmark: mlx-community\/Qwen3-8B-4bit/);
  assert.match(markdown, /Generation 120\.0 tok\/s|generation 120\.0 tok\/s/i);
  assert.match(markdown, /Apple M4 Max, 64\.0 GiB, macOS 27\.0/);
  assert.doesNotMatch(`${text(files[0]!)}${markdown}`, /\/Users\/someone/);
  assert.deepEqual(benchmarkPublishSubject(receipt), { type: "benchmark", model: receipt.model.id, createdAt: receipt.createdAt });
  const scan = scanPublishFiles(files, "gist");
  assert.deepEqual(scan.problems, []);
  assert.equal(scan.redactions, 0, "token counts are numbers, not credentials");
});

test("token counts stay; credential-like token fields are still redacted", async () => {
  const { redactSecretTextWithCount } = await import("../packages/shared/src/secret-text-redaction.ts");
  const redacted = redactSecretTextWithCount(
    JSON.stringify({ promptTokens: 512, draftTokens: null, accessTokens: 3, token: 42, apiToken: "abcdef0123456789", refreshToken: "zzz", maxTokens: "128" }),
  );
  const value = JSON.parse(redacted.text) as Record<string, unknown>;
  assert.equal(value.promptTokens, 512);
  assert.equal(value.draftTokens, null);
  assert.equal(value.accessTokens, "[REDACTED]");
  assert.equal(value.token, "[REDACTED]", "a singular token field is a credential even when numeric");
  assert.equal(value.apiToken, "[REDACTED]");
  assert.equal(value.refreshToken, "[REDACTED]");
  assert.equal(value.maxTokens, "[REDACTED]", "only numbers are exempt");
});

test("numeric one-time codes under singular token names stay redacted; real counts stay", async () => {
  const { redactSecretTextWithCount } = await import("../packages/shared/src/secret-text-redaction.ts");
  const fields = {
    verificationToken: 482913,
    deviceToken: 1234567,
    pinToken: 9921,
    deviceTokens: 2,
    tokenCount: 77,
    timeToFirstTokenMs: 40,
    generationTokensPerSecond: 120.5,
    cachedTokens: 0,
  };
  const value = JSON.parse(redactSecretTextWithCount(JSON.stringify(fields)).text) as Record<string, unknown>;
  assert.equal(value.verificationToken, "[REDACTED]");
  assert.equal(value.deviceToken, "[REDACTED]");
  assert.equal(value.pinToken, "[REDACTED]");
  assert.equal(value.deviceTokens, "[REDACTED]");
  assert.equal(value.tokenCount, 77);
  assert.equal(value.timeToFirstTokenMs, 40);
  assert.equal(value.generationTokensPerSecond, 120.5);
  assert.equal(value.cachedTokens, 0);
});

test("only allow-listed count keys stay; any other token key with a number is redacted", async () => {
  const { redactSecretTextWithCount } = await import("../packages/shared/src/secret-text-redaction.ts");
  const fields = { prompt_tokens: 12, completion_tokens: 3, maxOutputTokens: 4096, userTokens: 5, sessionTokens: 9, smsTokenCode: 123456, tokensLeft: 7 };
  const value = JSON.parse(redactSecretTextWithCount(JSON.stringify(fields)).text) as Record<string, unknown>;
  assert.equal(value.prompt_tokens, 12);
  assert.equal(value.completion_tokens, 3);
  assert.equal(value.maxOutputTokens, 4096);
  for (const key of ["userTokens", "sessionTokens", "smsTokenCode", "tokensLeft"]) assert.equal(value[key], "[REDACTED]", key);
});

test("path-like ids of every form are reduced, and unknown receipt fields are not published", () => {
  for (const [id, expected] of [
    ["\\\\fileserver\\share\\models\\q.gguf", "local model q.gguf"],
    ["//fileserver/share/q.gguf", "local model q.gguf"],
    ["FILE:///Users/me/q", "local model q"],
    ["File:/Users/me/q", "local model q"],
    ["../../secret/q.gguf", "local model q.gguf"],
    ["models/../../secret/q", "local model q"],
    ["./q", "local model q"],
    ["~", "local model"],
    ["lmstudio/publisher/q.gguf", "lmstudio/publisher/q.gguf"],
  ] as const) {
    assert.equal(publishableModelId(id), expected, id);
  }
  const extended = {
    ...receipt,
    hostName: "testuser-macbook",
    machine: { ...receipt.machine, serialNumber: "C02XYZ" },
    model: { ...receipt.model, localPath: "/Users/me/Models/q" },
    settings: { ...receipt.settings, promptText: "secret prompt" },
    runs: receipt.runs.map((run) => ({ ...run, answer: "secret answer" })),
    summary: { ...receipt.summary, note: "x" },
  } as OrvletEngineBenchmarkReceipt;
  const published = JSON.stringify(publishableBenchmarkReceipt(extended));
  assert.doesNotMatch(published, /hostName|testuser-macbook|serialNumber|localPath|\/Users|promptText|secret|"note"/);
  assert.deepEqual(JSON.parse(published).runs[0], receipt.runs[0]);
  const files = benchmarkPublishFiles(extended).map((file) => Buffer.from(file.dataBase64, "base64").toString("utf8")).join("\n");
  assert.doesNotMatch(files, /testuser-macbook|C02XYZ|secret/);
});

test("a model id that looks like a local path is published as its last component", () => {
  assert.equal(publishableModelId("mlx-community/Qwen3-8B-4bit"), "mlx-community/Qwen3-8B-4bit");
  assert.equal(publishableModelId("library/abc/Models/q.gguf"), "library/abc/Models/q.gguf");
  assert.equal(publishableModelId("/Users/me/Models/secret-client/q.gguf"), "local model q.gguf");
  assert.equal(publishableModelId("~/Models/q"), "local model q");
  assert.equal(publishableModelId("file:///Users/me/m"), "local model m");
  assert.equal(publishableModelId("C:\\models\\m.gguf"), "local model m.gguf");
  const local = {
    ...receipt,
    model: { ...receipt.model, id: "/Users/me/Models/client-x/main", draftModel: "/Users/me/Models/client-x/draft" },
  };
  const text = benchmarkPublishFiles(local)
    .map((file) => Buffer.from(file.dataBase64, "base64").toString("utf8"))
    .join("\n");
  assert.doesNotMatch(text, /\/Users\/me|client-x/);
  assert.match(text, /local model main/);
  assert.match(text, /local model draft/);
  assert.equal(benchmarkPublishTitle(local), "Orvlet Engine benchmark: local model main");
  assert.deepEqual(benchmarkPublishSubject(local).model, "local model main");
});

test("nothing is sent until Publish; then one gist request with exactly the previewed files", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-benchmark-publish-"));
  const log = join(root, "gh-log.jsonl");
  const gh = join(root, "gh");
  await writeFile(
    gh,
    `#!/usr/bin/env node
const fs = require("node:fs");
const args = process.argv.slice(2);
const inputIndex = args.indexOf("--input");
const body = inputIndex >= 0 ? fs.readFileSync(args[inputIndex + 1], "utf8") : null;
fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ args, body }) + "\\n");
if (args[0] === "--version") { console.log("gh version 2.0.0"); process.exit(0); }
if (args[0] === "api" && args[2] === "POST") { console.log(JSON.stringify({ id: "g1", html_url: "https://gist.github.com/me/g1" })); process.exit(0); }
process.exit(0);
`,
  );
  await chmod(gh, 0o755);
  const calls = async () =>
    (await readFile(log, "utf8").catch(() => ""))
      .split("\n")
      .filter(Boolean)
      .map((line) => JSON.parse(line) as { args: string[]; body: string | null });
  const service = createPublishingService({ rootDir: join(root, "publishing"), ghCommand: gh, homeDir: () => root });
  try {
    const files = benchmarkPublishFiles(receipt);
    // Opening the dialog: destinations, the preview scan and earlier publications. No request.
    const destination = await service.addDestination({ kind: "gist", host: "github.com" });
    scanPublishFiles(files, "gist");
    await service.listPublications({ subject: benchmarkPublishSubject(receipt) });
    assert.equal((await calls()).filter((call) => call.args[0] === "api").length, 0, "no gist request before Publish");

    const record = await service.publish({
      destinationId: destination.id,
      title: benchmarkPublishTitle(receipt),
      subject: benchmarkPublishSubject(receipt),
      files,
      acceptRedaction: false,
    });
    const posts = (await calls()).filter((call) => call.args[0] === "api" && call.args.includes("POST"));
    assert.equal(posts.length, 1, "exactly one request");
    const body = JSON.parse(posts[0]!.body!) as { public: boolean; files: Record<string, { content: string }> };
    assert.equal(body.public, false);
    assert.deepEqual(Object.keys(body.files), ["benchmark.json", "benchmark.md"]);
    // Exactly the previewed text (the scan's output, which the dialog shows).
    const preview = scanPublishFiles(files, "gist");
    assert.equal(body.files["benchmark.json"]!.content, preview.files[0]!.text);
    assert.equal(body.files["benchmark.md"]!.content, preview.files[1]!.text);
    assert.deepEqual(JSON.parse(body.files["benchmark.json"]!.content), JSON.parse(text(files[0]!)));
    assert.equal(record.link, "https://gist.github.com/me/g1");
    assert.deepEqual(record.subject, benchmarkPublishSubject(receipt));
    assert.deepEqual((await service.listPublications({ subject: benchmarkPublishSubject(receipt) })).map((entry) => entry.id), [record.id]);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("a folder destination receives the two files once", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-benchmark-folder-"));
  const folder = join(root, "shared");
  const { mkdir } = await import("node:fs/promises");
  await mkdir(folder);
  const service = createPublishingService({ rootDir: join(root, "publishing"), homeDir: () => root, now: () => Date.UTC(2026, 8, 28) });
  try {
    const destination = await service.addDestination({ kind: "folder", path: folder, name: "Shared" });
    assert.deepEqual(await readdir(folder), [], "adding a destination writes nothing");
    const record = await service.publish({
      destinationId: destination.id,
      title: benchmarkPublishTitle(receipt),
      subject: benchmarkPublishSubject(receipt),
      files: benchmarkPublishFiles(receipt),
      acceptRedaction: false,
    });
    const [published] = await readdir(folder);
    assert.ok(published, "one publication folder");
    assert.deepEqual((await readdir(join(folder, published))).sort(), ["benchmark.json", "benchmark.md"]);
    assert.equal(record.files.length, 2);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
