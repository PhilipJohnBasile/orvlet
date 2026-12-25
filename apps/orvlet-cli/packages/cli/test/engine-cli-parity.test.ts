// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/engine-cli-parity.test.ts
// `orvlet engine load` options and --estimate-only, `ps` with several slots, `chat` through the
// keeper, and `import` (specs/persistent-provider-hosts.md, "CLI parity"). The daemon is this CLI's
// real entry started as `orvlet engine __keeper`; the engine is a fake Node script speaking the
// control protocol and serving a streamed /v1/chat/completions. Everything runs in a temporary home.
import assert from "node:assert/strict";
import { chmod, lstat, mkdir, mkdtemp, readFile, readlink, realpath, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { PassThrough, Readable } from "node:stream";
import { test, type TestContext } from "node:test";
import { engineLoadParams, parseEngineDaemonArgs } from "../src/engine-daemon/args.js";
import { chatTurnStats, formatChatStats } from "../src/engine-daemon/chat.js";
import { estimateLoad } from "../src/engine-daemon/estimate.js";
import { formatResidentSlots } from "../src/engine-daemon/format.js";
import { runEngineCommand } from "../src/engine-logs/command.js";
import { processIsAlive, providerHostFolderForHome, readProviderHostRecord } from "@orvlet/shared/provider-host-record";

const CLI_ENTRY = resolve(import.meta.dirname, "../src/main.ts");
const GB = 1024 ** 3;

const FAKE_ENGINE = `
const fs = require("node:fs");
const http = require("node:http");
const readline = require("node:readline");
let token = null;
const GB = 1024 ** 3;
const slots = [];
const models = [
  { id: "mlx-community/Qwen3-8B-4bit", name: "Qwen3-8B-4bit", source: "orvlet", format: "mlx", path: "/m/q", sizeBytes: 4 * GB, kind: "chat", readiness: "ready", contextTokens: 32768, layers: 36, kvHeads: 8, headSize: 128 },
  { id: "draft-small", name: "draft-small", source: "orvlet", format: "mlx", path: "/m/d", sizeBytes: 1 * GB, kind: "chat", readiness: "ready" },
];
const status = () => ({
  state: slots.length ? "ready" : "idle",
  model: slots.length ? { id: slots[0].id, name: slots[0].id, format: "mlx", contextTokens: 8192, weightsBytes: 4 * GB, loadedAt: 1, loadSeconds: 2, supportsTools: true } : null,
  memory: { budgetBytes: 100 * GB, availableBytes: 80 * GB, reservedBytes: 0, mlxActiveBytes: 0, mlxCacheBytes: 0, mlxPeakBytes: 0, processFootprintBytes: 1 * GB, physicalBytes: 64 * GB },
  conditions: { memoryPressure: 0, thermalState: 0, lowPowerMode: false },
  requestsServed: 0, requestsWaiting: 0, promptReuse: true, retainedPromptTokens: 0, lastReusedPromptTokens: 0, idleUnloadSeconds: 900,
  modelsDirectory: process.env.FAKE_MODELS_DIR,
});
const out = (message) => process.stdout.write(JSON.stringify(message) + "\\n");
const sleep = (ms) => new Promise((done) => setTimeout(done, ms));
readline.createInterface({ input: process.stdin }).on("line", (line) => {
  const message = JSON.parse(line);
  if (message.type === "hello") {
    token = message.token;
    const server = http.createServer((request, response) => {
      if (request.headers.authorization !== "Bearer " + token) { response.writeHead(401); response.end("{}"); return; }
      let body = "";
      request.on("data", (chunk) => { body += chunk; });
      request.on("end", async () => {
        fs.appendFileSync(process.env.FAKE_CHAT_FILE, body + "\\n");
        const parsed = JSON.parse(body);
        if (request.url === "/v1/systemone") {
          const question = parsed.questions.answer;
          const answers = {
            noul: { type: "noul", noul: 0.7 },
            choice: { type: "choice", choice: Object.keys(question.criteria ?? {})[1], probabilities: Object.fromEntries(Object.keys(question.criteria ?? {}).map((label, i) => [label, i === 1 ? 0.8 : 0.2])), confidence: 0.278 },
            score: { type: "score", score: 1.8, legend: { 0: "low", 1: "mid", 2: "high" }, probabilities: { 0: 0.1, 1: 0.1, 2: 0.8 }, confidence: 0.4 },
          };
          response.writeHead(parsed.model === "missing" ? 404 : 200, { "content-type": "application/json" });
          response.end(JSON.stringify(parsed.model === "missing" ? { error: { message: "This endpoint does not serve 'missing'." } } : { model: parsed.model, answers: { answer: answers[question.type] }, usage: { input_tokens: 9, output_tokens: 3 }, orvlet: { method: "fake", calibration: "uncalibrated", generations: 2 } }));
          return;
        }
        if (parsed.model === "missing") {
          response.writeHead(404, { "content-type": "application/json" });
          response.end(JSON.stringify({ error: { message: "This endpoint does not serve 'missing'." } }));
          return;
        }
        response.writeHead(200, { "content-type": "text/event-stream" });
        const send = (payload) => response.write("data: " + JSON.stringify(payload) + "\\n\\n");
        send({ choices: [{ index: 0, delta: { role: "assistant" }, finish_reason: null }] });
        await sleep(40);
        send({ choices: [{ index: 0, delta: { reasoning_content: "scripted earlier reasoning" }, finish_reason: null }] });
        for (const piece of ["Hello", " from", " fake"]) {
          send({ choices: [{ index: 0, delta: { content: piece }, finish_reason: null }] });
          await sleep(20);
        }
        send({ choices: [{ index: 0, delta: {}, finish_reason: "stop" }] });
        send({ choices: [], usage: { prompt_tokens: 12, completion_tokens: 3, prompt_tokens_details: { cached_tokens: 4 } } });
        response.end("data: [DONE]\\n\\n");
      });
    });
    server.listen(0, "127.0.0.1", () => out({ type: "ready", protocol: 1, pid: process.pid, port: server.address().port, version: "fake-parity", capabilities: ["openai-chat"] }));
    return;
  }
  if (message.type !== "request") return;
  const reply = (result) => out({ type: "response", id: message.id, ok: true, result });
  if (message.method === "status") return reply(status());
  if (message.method === "listModels") return reply(models);
  if (message.method === "loadedModels") return reply(slots);
  if (message.method === "load") {
    fs.appendFileSync(process.env.FAKE_LOAD_FILE, JSON.stringify(message.params) + "\\n");
    const id = message.params.model ?? "mlx-community/Qwen3-8B-4bit";
    for (const slot of slots) slot.selected = false;
    slots.unshift({ id, name: id, format: "mlx", sizeBytes: 4 * GB, contextTokens: 8192, selected: true, keepLoaded: message.params.keepLoaded === true,
      idleUnloadSeconds: message.params.keepLoaded ? 0 : (message.params.idleUnloadSeconds ?? 900),
      ...(message.params.keepLoaded ? {} : { expiresAt: Date.now() / 1000 + (message.params.idleUnloadSeconds ?? 900) }), busy: false,
      ...(message.params.preset ? { alias: message.params.preset } : {}) });
    return reply(status());
  }
  out({ type: "response", id: message.id, ok: false, error: { code: "unknown", message: "unknown" } });
});
process.stdin.on("end", () => process.exit(0));
`;

function capture() {
  const stream = new PassThrough();
  let text = "";
  stream.on("data", (chunk: Buffer) => {
    text += chunk.toString("utf8");
  });
  return { stream, text: () => text };
}

async function setUp(t: TestContext) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-engine-parity-"));
  const engineScript = join(home, "fake-engine.cjs");
  await writeFile(engineScript, FAKE_ENGINE);
  const engine = join(home, "orvlet-engine");
  await writeFile(engine, `#!/bin/sh\nexec "${process.execPath}" "${engineScript}"\n`);
  await chmod(engine, 0o700);
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await writeFile(join(home, ".orvlet", "v2", "setting.json"), "{}");
  const files = { load: join(home, "load.jsonl"), chat: join(home, "chat.jsonl") };
  await writeFile(files.load, "");
  await writeFile(files.chat, "");
  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: home,
    ORVLET_DESKTOP_HOME_DIR: home,
    ORVLET_ENGINE_EXECUTABLE: engine,
    FAKE_LOAD_FILE: files.load,
    FAKE_CHAT_FILE: files.chat,
    FAKE_MODELS_DIR: join(home, ".orvlet", "models"),
  };
  delete env.ORVLET_DATA_BASE_DIR;
  delete env.ORVLET_DISABLE_ORVLET_ENGINE;
  const folder = providerHostFolderForHome(home);
  t.after(async () => {
    const record = await readProviderHostRecord(folder).catch(() => ({ kind: "none" as const }));
    if (record.kind === "record") {
      for (const pid of [record.record.keeperPid, record.record.enginePid]) {
        if (processIsAlive(pid)) {
          try {
            process.kill(pid, "SIGKILL");
          } catch {
            // Gone.
          }
        }
      }
    }
    await rm(home, { recursive: true, force: true });
  });
  const run = async (argv: string[], stdin?: string, interactive = false) => {
    const stdout = capture();
    const stderr = capture();
    const code = await runEngineCommand({
      argv,
      stdout: stdout.stream,
      stderr: stderr.stream,
      env,
      stdin: Object.assign(Readable.from(stdin === undefined ? [] : [stdin]), { isTTY: interactive }),
      keeperCommand: { file: process.execPath, args: ["--import", "tsx", CLI_ENTRY, "engine", "__keeper"] },
    });
    return { code, out: stdout.text(), err: stderr.text() };
  };
  const lines = async (path: string) =>
    (await readFile(path, "utf8")).split("\n").filter(Boolean).map((line) => JSON.parse(line) as Record<string, unknown>);
  return { home, run, files, lines, models: join(home, ".orvlet", "models") };
}

test("load arguments: every option validated, ownership, --preset exclusivity and the control params", () => {
  const parsed = parseEngineDaemonArgs([
    "load", "m", "--context", "8192", "--kv-bits", "16", "--draft-model", "d", "--draft-tokens", "4", "--parallel", "2",
    "--flash-attention", "on", "--prefill-chunk", "256", "--adapter", "my-adapter", "--keep-loaded", "--idle-seconds", "600",
  ]);
  assert.ok(!("error" in parsed));
  assert.deepEqual(engineLoadParams(parsed), {
    model: "m", contextTokens: 8192, kvBits: 16, draftModel: "d", draftTokens: 4, parallel: 2, flashAttention: "on",
    prefillChunk: 256, adapter: "my-adapter", keepLoaded: true, idleUnloadSeconds: 600,
  });
  const preset = parseEngineDaemonArgs(["load", "--preset", "fast", "--idle-seconds", "30"]);
  assert.ok(!("error" in preset));
  assert.deepEqual(engineLoadParams(preset), { preset: "fast", idleUnloadSeconds: 30 });
  for (const argv of [
    ["load", "--preset", "fast", "m"],
    ["load", "--preset", "fast", "--context", "8192"],
    ["load", "m", "--prefill-chunk", "100"],
    ["load", "m", "--draft-tokens", "9"],
    ["load", "m", "--draft-tokens", "2"],
    ["load", "m", "--flash-attention", "maybe"],
    ["load", "m", "--idle-seconds", "86401"],
    ["load", "m", "--estimate-only", "--keep-loaded"],
    ["status", "--keep-loaded"],
    ["chat", "--context", "4"],
    ["chat", "--thinking-history", "sometimes"],
    ["load", "m", "--thinking-history", "keep"],
    ["import"],
    ["import", "x", "--copy", "--symlink"],
    ["import", "x", "--repository", "no-slash"],
    ["load", "m", "--dry-run"],
  ]) {
    assert.ok("error" in parseEngineDaemonArgs(argv), argv.join(" "));
  }
  for (const policy of ["exclude", "keep"]) {
    const args = parseEngineDaemonArgs(["chat", "--thinking-history", policy]);
    assert.ok(!("error" in args));
    assert.equal(args.excludeThinkingBlocks, policy === "exclude");
  }
  const chat = parseEngineDaemonArgs(["chat", "m", "-p", "hi", "-s", "be brief", "--max-tokens", "64", "--temperature", "0.2", "--ttl", "60", "--stats"]);
  assert.deepEqual(chat, { command: "chat", json: false, refresh: false, model: "m", prompt: "hi", system: "be brief", maxTokens: 64, temperature: 0.2, ttl: 60, stats: true });
});

test("estimate: weights, KV cache at the context and precision, draft weights and overhead", () => {
  const models = [
    { id: "m", name: "m", source: "orvlet", format: "mlx", path: "/m", sizeBytes: 4 * GB, kind: "chat" as const, readiness: "ready", contextTokens: 32768, layers: 36, kvHeads: 8, headSize: 128 },
    { id: "d", name: "d", source: "orvlet", format: "mlx", path: "/d", sizeBytes: 1 * GB, kind: "chat" as const, readiness: "ready" },
  ];
  const full = estimateLoad({ models, model: "m", context: 8192, physicalBytes: 64 * GB });
  assert.ok(!("error" in full));
  // 36 layers × 8 heads × (128 + 128) × 2 bytes = 147,456 bytes per token at 16 bits.
  assert.equal(full.fit.kvCacheBytes, 147_456 * 8192);
  assert.equal(full.fit.weightsBytes, 4 * GB);
  const quantized = estimateLoad({ models, model: "m", context: 8192, kvBits: 8, draftModel: "d", physicalBytes: 64 * GB });
  assert.ok(!("error" in quantized));
  assert.equal(quantized.fit.kvCacheBytes, (147_456 * 8192) / 2);
  assert.equal(quantized.fit.weightsBytes, 5 * GB);
  const own = estimateLoad({ models, model: "m", physicalBytes: 64 * GB });
  assert.ok(!("error" in own) && own.contextTokens === 32768);
  const unknown = estimateLoad({ models, model: "d", physicalBytes: 64 * GB });
  assert.ok(!("error" in unknown) && unknown.kvCacheUnknown && unknown.fit.kvCacheBytes === undefined);
  assert.ok("error" in estimateLoad({ models, model: "nope", physicalBytes: 64 * GB }));
});

test("chat stats and slot lines are computed from the measurements", () => {
  const stats = chatTurnStats({ sentAt: 0, firstTokenAt: 250, lastTokenAt: 1250, endedAt: 1300, usage: { promptTokens: 20, cachedPromptTokens: 8, completionTokens: 51 } });
  assert.equal(stats.timeToFirstTokenMs, 250);
  assert.equal(stats.tokensPerSecond, 50);
  assert.equal(formatChatStats(stats), "[first token 0.25 s | 50.0 tokens/s | prompt 20 tokens (8 cached) | output 51 tokens | total 1.30 s]");
  const text = formatResidentSlots(
    [
      { id: "a", name: "a", format: "mlx", sizeBytes: 2 * GB, contextTokens: 4096, selected: true, keepLoaded: false, idleUnloadSeconds: 300, expiresAt: 1_000 + 240, busy: false },
      { id: "b", name: "b", format: "gguf", alias: "fast", sizeBytes: GB, selected: false, keepLoaded: true, idleUnloadSeconds: 0, busy: false },
    ],
    1_000_000,
  );
  assert.match(text, /^\* a {2}\(MLX, 2\.0 GB, context 4,096 tokens, unloads in 4m \(idle limit 300 s\)\)$/mu);
  assert.match(text, /^ {2}b {2}\(GGUF, 1\.0 GB, alias fast, kept loaded\)$/mu);
});

test("load options, estimate, ps and chat through a detached daemon", async (t) => {
  const { run, files, lines } = await setUp(t);
  assert.equal((await run(["up"])).code, 0);
  t.after(() => run(["down"]));

  const estimate = await run(["load", "mlx-community/Qwen3-8B-4bit", "--context", "8192", "--estimate-only"]);
  assert.equal(estimate.code, 0, estimate.err);
  assert.match(estimate.out, /nothing was loaded/u);
  assert.match(estimate.out, /KV cache {5}1\.1 GB \(8,192 tokens, 16-bit\)/u);
  assert.deepEqual(await lines(files.load), [], "an estimate sends no load");

  const load = await run(["load", "mlx-community/Qwen3-8B-4bit", "--context", "8192", "--parallel", "2", "--keep-loaded"]);
  assert.equal(load.code, 0, load.err);
  const preset = await run(["load", "--preset", "fast", "--idle-seconds", "120"]);
  assert.equal(preset.code, 0, preset.err);
  assert.deepEqual(await lines(files.load), [
    { model: "mlx-community/Qwen3-8B-4bit", contextTokens: 8192, parallel: 2, keepLoaded: true },
    { preset: "fast", idleUnloadSeconds: 120 },
  ]);

  const ps = await run(["ps"]);
  assert.equal(ps.code, 0, ps.err);
  assert.match(ps.out, /^\* mlx-community\/Qwen3-8B-4bit .*alias fast, unloads in [12]m/mu);
  assert.match(ps.out, /^ {2}mlx-community\/Qwen3-8B-4bit .*kept loaded\)$/mu);
  const psJson = JSON.parse((await run(["ps", "--json"])).out) as { models: unknown[] };
  assert.equal(psJson.models.length, 2);

  const chat = await run(["chat", "mlx-community/Qwen3-8B-4bit", "-p", "Say hello", "-s", "Be brief", "--max-tokens", "16", "--ttl", "90", "--thinking-history", "exclude", "--stats"]);
  assert.equal(chat.code, 0, chat.err);
  assert.equal(chat.out, "Hello from fake\n");
  assert.match(chat.err, /^\[first token \d+\.\d\d s \| \d+\.\d tokens\/s \| prompt 12 tokens \(4 cached\) \| output 3 tokens \| total \d+\.\d\d s\]$/mu);
  const sent = await lines(files.chat);
  assert.deepEqual(sent[0], {
    model: "mlx-community/Qwen3-8B-4bit",
    messages: [{ role: "system", content: "Be brief" }, { role: "user", content: "Say hello" }],
    stream: true,
    stream_options: { include_usage: true },
    max_tokens: 16,
    ttl: 90,
    exclude_thinking_blocks: true,
  });

  // Without a model: the selected loaded model; the prompt from stdin; JSON output.
  const piped = await run(["chat", "--json"], "From stdin\n");
  assert.equal(piped.code, 0, piped.err);
  const answer = JSON.parse(piped.out) as { model: string; text: string; usage: { completionTokens: number } };
  assert.equal(answer.text, "Hello from fake");
  assert.equal(answer.usage.completionTokens, 3);
  assert.equal((await lines(files.chat))[1]?.model, "mlx-community/Qwen3-8B-4bit");

  const multi = await run(["chat", "--thinking-history", "keep"], "first\nsecond\n/exit\n", true);
  assert.equal(multi.code, 0, multi.err);
  assert.equal(multi.out.includes("scripted earlier reasoning"), false);
  const last = (await lines(files.chat)).at(-1);
  assert.equal(last?.exclude_thinking_blocks, false);
  assert.deepEqual(last?.messages, [
    { role: "user", content: "first" },
    { role: "assistant", content: "Hello from fake", reasoning_content: "scripted earlier reasoning" },
    { role: "user", content: "second" },
  ]);

  const missing = await run(["chat", "missing", "-p", "x"]);
  assert.equal(missing.code, 1);
  assert.match(missing.err, /does not serve 'missing'/u);
});

async function ggufFile(path: string, bytes = 4096): Promise<void> {
  const buffer = Buffer.alloc(bytes, 7);
  buffer.write("GGUF", 0, "latin1");
  await writeFile(path, buffer);
}

test("import copies, hard-links or symlinks, never moves, plans a dry run and refuses what it cannot adopt", async (t) => {
  const { home, run, models } = await setUp(t);
  const loose = join(home, "Downloads");
  await mkdir(loose, { recursive: true });
  const source = join(loose, "Tiny-Model-Q4_K_M.gguf");
  await ggufFile(source);
  const before = await stat(source);

  const dry = await run(["import", source, "--dry-run"]);
  assert.equal(dry.code, 0, dry.err);
  assert.match(dry.out, /Would import GGUF model local\/Tiny-Model-Q4_K_M/u);
  await assert.rejects(stat(models), "a dry run writes nothing");

  const copied = await run(["import", source, "--json"]);
  assert.equal(copied.code, 0, copied.err);
  const result = JSON.parse(copied.out) as { destination: string; files: { path: string; size: number; sha256: string }[] };
  assert.equal(result.destination, join(models, "local--Tiny-Model-Q4_K_M--Tiny-Model-Q4_K_M"));
  const record = JSON.parse(await readFile(join(result.destination, ".orvlet-model.json"), "utf8")) as Record<string, unknown>;
  assert.equal(record.imported, true);
  assert.equal(record.importMode, "copy");
  assert.deepEqual(record.license, { id: null, name: null, link: null });
  assert.match(result.files[0]?.sha256 ?? "", /^[0-9a-f]{64}$/u);
  assert.equal((await stat(join(result.destination, "Tiny-Model-Q4_K_M.gguf"))).ino !== before.ino, true);

  const linked = await run(["import", source, "--hard-link", "--repository", "me/tiny"]);
  assert.equal(linked.code, 0, linked.err);
  assert.equal((await stat(join(models, "me--tiny--Tiny-Model-Q4_K_M", "Tiny-Model-Q4_K_M.gguf"))).ino, before.ino);

  const symlinked = await run(["import", source, "--symlink", "--repository", "me/tiny-link"]);
  assert.equal(symlinked.code, 0, symlinked.err);
  const linkPath = join(models, "me--tiny-link--Tiny-Model-Q4_K_M", "Tiny-Model-Q4_K_M.gguf");
  assert.ok((await lstat(linkPath)).isSymbolicLink());
  assert.equal(await readlink(linkPath), await realpath(source));

  // The source is untouched by all three.
  const after = await stat(source);
  assert.equal(after.ino, before.ino);
  assert.equal(after.size, before.size);
  assert.equal(after.mtimeMs, before.mtimeMs);

  // Refusals: same destination again, not a GGUF, a later split part, a path inside the models folder.
  assert.match((await run(["import", source])).err, /already exists/u);
  const notGguf = join(loose, "notes.gguf");
  await writeFile(notGguf, "hello");
  assert.match((await run(["import", notGguf])).err, /not a GGUF file/u);
  await ggufFile(join(loose, "Big-00001-of-00002.gguf"));
  await ggufFile(join(loose, "Big-00002-of-00002.gguf"));
  assert.match((await run(["import", join(loose, "Big-00002-of-00002.gguf")])).err, /part 2 of a split model/u);
  const split = await run(["import", join(loose, "Big-00001-of-00002.gguf"), "--json"]);
  assert.equal(split.code, 0, split.err);
  assert.equal((JSON.parse(split.out) as { files: unknown[] }).files.length, 2);
  assert.match((await run(["import", join(result.destination, "Tiny-Model-Q4_K_M.gguf")])).err, /already inside Orvlet's models folder/u);
  // A link inside the models folder counts as inside, even though its target is not.
  assert.match((await run(["import", linkPath])).err, /already inside Orvlet's models folder/u);

  // A Hugging Face cache keeps a GGUF as a link to a blob named by its hash: the link's name is used.
  const blobs = join(home, "hub", "blobs");
  const snapshot = join(home, "hub", "snapshots", "rev");
  await mkdir(blobs, { recursive: true });
  await mkdir(snapshot, { recursive: true });
  await ggufFile(join(blobs, "3f2a9c"));
  await symlink(join(blobs, "3f2a9c"), join(snapshot, "Cached-Q8_0.gguf"));
  const cached = await run(["import", join(snapshot, "Cached-Q8_0.gguf"), "--json"]);
  assert.equal(cached.code, 0, cached.err);
  const cachedResult = JSON.parse(cached.out) as { destination: string; files: { path: string }[] };
  assert.equal(cachedResult.destination, join(models, "local--Cached-Q8_0--Cached-Q8_0"));
  assert.equal(cachedResult.files[0]?.path, "Cached-Q8_0.gguf");
  assert.ok((await lstat(join(cachedResult.destination, "Cached-Q8_0.gguf"))).isFile(), "a copy is a regular file");

  // An MLX folder: complete folders only.
  const mlx = join(loose, "Tiny-MLX");
  await mkdir(mlx);
  await writeFile(join(mlx, "config.json"), "{}");
  assert.match((await run(["import", mlx])).err, /not a complete MLX model folder/u);
  await writeFile(join(mlx, "tokenizer.json"), "{}");
  await writeFile(join(mlx, "model.safetensors"), "weights");
  const folder = await run(["import", mlx, "--repository", "me/tiny-mlx", "--json"]);
  assert.equal(folder.code, 0, folder.err);
  assert.equal((JSON.parse(folder.out) as { destination: string }).destination, join(models, "me--tiny-mlx"));
  assert.equal((await readFile(join(mlx, "model.safetensors"), "utf8")), "weights");
});

test("ask, classify and score send one typed decision through the keeper and print the answer", async (t) => {
  const { run, files, lines } = await setUp(t);
  assert.equal((await run(["up"])).code, 0);
  t.after(() => run(["down"]));
  const model = "mlx-community/Qwen3-8B-4bit";
  assert.equal((await run(["load", model])).code, 0);

  const ask = await run(["ask", "--text", "The server is down for every customer.", "--question", "Is this urgent?"]);
  assert.equal(ask.code, 0, ask.err);
  assert.equal(ask.out, "yes: probability of yes 70.0%\n");
  const classify = await run(["classify", model, "--labels", "billing,outage,other", "--instructions", "Which team owns it?"], "Customers cannot log in.");
  assert.equal(classify.code, 0, classify.err);
  assert.match(classify.out, /^outage\n {2}billing: 20\.0%\n {2}outage: 80\.0%\n {2}other: 20\.0%\nconfidence 0\.278 /u);
  const score = await run(["score", "--text", "Total outage.", "--levels", "low,mid,high", "--json"]);
  assert.equal(score.code, 0, score.err);
  const json = JSON.parse(score.out) as { model: string; answer: { score: number }; usage: unknown };
  assert.equal(json.model, model, "the loaded model is the default");
  assert.equal(json.answer.score, 1.8);

  const sent = (await lines(files.chat)).filter((entry) => "questions" in entry) as { model: string; state: string; questions: { answer: Record<string, unknown> } }[];
  assert.equal(sent.length, 3);
  assert.deepEqual(sent[0]!.questions.answer, { type: "noul", instructions: "Is this urgent?" });
  assert.equal(sent[1]!.state, "Customers cannot log in.");
  assert.deepEqual(sent[1]!.questions.answer, { type: "choice", instructions: "Which team owns it?", criteria: { billing: null, outage: null, other: null } });
  assert.deepEqual(sent[2]!.questions.answer, { type: "score", instructions: "Decide from the text.", criteria: ["low", "mid", "high"] });

  const refused = await run(["classify", "missing", "--text", "x", "--labels", "a,b"]);
  assert.notEqual(refused.code, 0);
  assert.match(refused.err, /does not serve 'missing'/u);
  assert.equal((await run(["classify", "--text", "x", "--labels", "a"])).code, 2);
  assert.equal((await run(["ask", "--question", "Is it?"])).code, 2, "no text is refused");
});
