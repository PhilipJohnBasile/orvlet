// Real local-model run of a bundled benchmark suite through the production `orvlet eval` CLI.
// Usage: node scripts/verify-eval-real-model.mjs --model-file <GGUF file> [--suite agentic-tools]
//          [--case <name>]... [--out <receipt.json>] [--context-window <server n_ctx>]
// Serves the model with `llama-server` on a free 127.0.0.1 port (never the Ollama port), runs the
// built CLI in a disposable HOME and Git repository, writes a receipt with every case result and
// stops the server. Nothing leaves this Mac; no real ~/.orvlet is read or written
// (specs/evaluations.md, "Benchmark suites"; specs/mtplx-aime-benchmark.md).
import { execFileSync, spawn } from "node:child_process";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { createServer } from "node:net";
import { basename, dirname, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "model-file": { type: "string" },
    suite: { type: "string", default: "agentic-tools" },
    case: { type: "string", multiple: true },
    out: { type: "string" },
    server: { type: "string", default: "llama-server" },
    "context-window": { type: "string", default: "16384" },
    // MLX alternative: serve a local MLX model directory with `python -m mlx_lm.server` instead of llama-server.
    "mlx-model": { type: "string" },
    python: { type: "string", default: "python3" },
  },
});
if (!values["model-file"] && !values["mlx-model"]) throw new Error("--model-file or --mlx-model is required");
const modelLabel = values["mlx-model"] ?? values["model-file"];
const CLI = resolve(import.meta.dirname, "../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const MODEL_ID = "default_model";

function freePort() {
  return new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });
}

/** A disposable HOME whose only provider is the local llama-server (OpenAI-compatible, no key). */
async function createDisposableHome(modelPort, properties) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-eval-real-model-"));
  await mkdir(join(dir, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(dir, ".orvlet", "cli"), { recursive: true });
  const personal = join(dir, ".orvlet", "v2", "provider_config.json");
  await writeFile(personal, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{
        providerId: "fixture", templateId: "local-openai-compatible", providerName: "Local llama-server", enabled: true,
        config: { group: "standard-personal", access: { type: "api-key" },
          api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${modelPort}/v1` }, personalModelIds: [MODEL_ID] },
      }] },
      modelConfigRules: { providerModelRules: [{ providerId: "fixture", modelId: MODEL_ID, config: { properties } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "fixture", modelId: MODEL_ID },
    },
  }));
  const env = {
    PATH: process.env.PATH, HOME: dir, USERPROFILE: dir,
    ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: dir, ORVLET_STORAGE_DIR: join(dir, ".orvlet"), ORVLET_SESSION_DB_PATH: join(dir, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: resolve(import.meta.dirname, "../config/provider/orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };
  return { home: dir, env, cleanup: () => rm(dir, { recursive: true, force: true }) };
}

const port = await freePort();
if (port === 11434) throw new Error("refusing the Ollama port");
const serverCommand = values["mlx-model"]
  ? [values.python, ["-m", "mlx_lm.server", "--model", values["mlx-model"], "--host", "127.0.0.1", "--port", String(port)]]
  : [values.server, ["-m", values["model-file"], "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", values["context-window"], "-ngl", "99"]];
const server = spawn(serverCommand[0], serverCommand[1], { stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stderr.on("data", (c) => (serverLog += c));
server.stdout.on("data", (c) => (serverLog += c));
const stopServer = () => server.kill("SIGTERM");
process.on("exit", stopServer);

let home;
let servingContextWindow;
try {
  const deadline = Date.now() + 180_000;
  for (;;) {
    try {
      if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) break;
    } catch {}
    if (server.exitCode !== null) throw new Error(`llama-server exited: ${serverLog.slice(-800)}`);
    if (Date.now() > deadline) throw new Error("llama-server did not become ready");
    await new Promise((r) => setTimeout(r, 1000));
  }
  // The model gets the context window the server reports (/props n_ctx), as Settings → Fetch
  // models pins it for llama.cpp (specs/provider-neutral-models.md), so the CLI sizes prompts and the
  // prompt profile for 16K instead of a catalog default.
  // mlx_lm.server has no /props and no fixed window: the pinned window is the --context-window value.
  if (values["mlx-model"]) servingContextWindow = Number(values["context-window"]);
  else {
    const props = await (await fetch(`http://127.0.0.1:${port}/props`)).json();
    servingContextWindow = props?.default_generation_settings?.n_ctx;
  }
  if (!Number.isInteger(servingContextWindow) || servingContextWindow <= 0) throw new Error("model server reported no n_ctx");
  home = await createDisposableHome(port, { contextWindow: servingContextWindow });
  const root = join(home.home, "repo");
  await mkdir(root, { recursive: true });
  const git = (...a) => execFileSync("git", a, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "bench@example.com");
  git("config", "user.name", "Bench");
  await writeFile(join(root, "README.md"), "benchmark fixture\n");
  git("add", "-A");
  git("commit", "-q", "-m", "fixture");
  execFileSync(process.execPath, [CLI, "eval", "--add-suite", values.suite, "--cwd", root], { cwd: root, env: home.env });
  git("add", "-A");
  git("commit", "-q", "-m", "suite");
  const args = ["eval", "--cwd", root, "--model", `fixture/${MODEL_ID}`, "--json"];
  for (const name of values.case ?? []) args.push("--case", name);
  const started = Date.now();
  const child = spawn(process.execPath, [CLI, ...args], { cwd: root, env: home.env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (c) => (stdout += c));
  child.stderr.on("data", (c) => (stderr += c));
  const exitCode = await new Promise((ok) => child.once("close", ok));
  const lines = stdout.split(/\r?\n/u).filter(Boolean).map((l) => JSON.parse(l));
  const results = lines.filter((l) => l.type === "result").map((l) => l.result);
  const receipt = {
    scope: `Real local ${values["mlx-model"] ? "MLX model via mlx_lm.server" : "GGUF model via llama-server"} on loopback, production eval CLI, disposable HOME and repository.`,
    modelFile: basename(modelLabel),
    suite: values.suite,
    exitCode,
    wallMs: Date.now() - started,
    passed: results.filter((r) => r.status === "passed").length,
    total: results.length,
    results: results.map((r) => ({
      caseName: r.caseName,
      status: r.status,
      durationMs: r.durationMs,
      totalTokens: r.totalTokens,
      error: r.error ?? null,
      assertions: r.assertions.map((a) => ({ description: a.description, passed: a.passed })),
    })),
    servingContextWindow,
    configuredContextWindow: servingContextWindow,
    // Every request fit the server's window: llama-server logs each prompt size and refuses
    // a prompt larger than n_ctx.
    maxPromptTokens: Math.max(0, ...[...serverLog.matchAll(/prompt eval time = .*?\/\s*(\d+) tokens/gu)].map((m) => Number(m[1]))),
    contextOverflowErrors: (serverLog.match(/exceeds the available context size/gu) ?? []).length,
    stderrTail: stderr.slice(-1500),
  };
  const text = JSON.stringify(receipt, null, 2);
  if (values.out) {
    await mkdir(dirname(resolve(values.out)), { recursive: true });
    await writeFile(values.out, text + "\n");
  }
  console.log(text);
} finally {
  stopServer();
  await home?.cleanup();
}
