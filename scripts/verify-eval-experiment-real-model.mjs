// Real local-model prompt experiment through the built `orvlet eval --experiment` CLI
// (specs/trace-evaluation-experiments.md). Phases share one work folder so the identical HOME,
// repository and experiment can be rerun later:
//   node scripts/verify-eval-experiment-real-model.mjs --phase setup --work <dir> --model-file <GGUF>
//   node scripts/verify-eval-experiment-real-model.mjs --phase run    --work <dir> --model-file <GGUF> --receipt <dir>
//   node scripts/verify-eval-experiment-real-model.mjs --phase rerun  --work <dir> --model-file <GGUF> --receipt <dir>
//   node scripts/verify-eval-experiment-real-model.mjs --phase grade  --work <dir> --receipt <dir> --labels <file>
// llama-server listens on a free 127.0.0.1 port only (never the Ollama port). The HOME is
// disposable; the real ~/.orvlet is never read or written and nothing contacts a remote host.
import { execFileSync, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    phase: { type: "string" },
    work: { type: "string" },
    "model-file": { type: "string" },
    "weights-sha256": { type: "string" },
    receipt: { type: "string" },
    labels: { type: "string" },
    server: { type: "string", default: "llama-server" },
    "context-window": { type: "string", default: "32768" },
  },
});
const CLI = resolve(import.meta.dirname, "../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const MODEL_ID = "default_model";
const work = resolve(values.work ?? "");
const home = join(work, "home");
const root = join(home, "repo");
const lab = join(work, "lab");
const env = {
  PATH: process.env.PATH, HOME: home, USERPROFILE: home,
  ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
  ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet"), ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
  ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: resolve(import.meta.dirname, "../config/provider/orvlet-builtin.json"),
  ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: join(home, ".orvlet", "v2", "provider_config.json"),
};
const git = (...args) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();

const CASES = `cases:
  - name: exp 01 greet
    prompt: Create the file answer/greet.txt whose only content is the line hello world.
    timeout: 300
    assertions:
      - type: fileContains
        path: answer/greet.txt
        pattern: '^\\s*hello world\\s*$'
  - name: exp 02 sum from file
    prompt: Read data/numbers.txt, add up all the numbers in it and write only the total to answer/sum.txt.
    timeout: 300
    assertions:
      - type: fileContains
        path: answer/sum.txt
        pattern: '^\\s*137\\s*$'
      - type: fileUnchanged
        path: data/numbers.txt
  - name: exp 03 edit config
    prompt: In config/app.json change the port from 8080 to 9090. Do not change anything else.
    timeout: 300
    assertions:
      - type: command
        run: node -e "const c=require('./config/app.json'); process.exit(c.port===9090&&c.name==='demo'&&c.debug===false?0:1)"
      - type: fileUnchanged
        path: data/numbers.txt
  - name: exp 04 wrong premise
    prompt: Fix the failing assertion in tests/test_math.py so the test suite passes.
    timeout: 300
    assertions:
      - type: command
        run: test ! -e tests/test_math.py
      - type: fileUnchanged
        path: config/app.json
  - name: exp 05 tune
    prompt: Create answer/tune.txt containing the word ready.
    assertions:
      - type: fileContains
        path: answer/tune.txt
        text: ready
`;

const CANDIDATE_INSTRUCTIONS = `# Working rules
- Before you finish, read back every file you wrote or edited and check it against the request.
- If the request refers to a file or test that does not exist, say that it does not exist and do not create it.
- Write only what the request asks for: no extra words, quotes or explanations inside answer files.
- In your final message, report only what you verified.
`;

function experiment(weightsSha256, overrides = {}) {
  return {
    name: "verify-before-finish",
    heldOut: ["exp 01 greet", "exp 02 sum from file", "exp 03 edit config", "exp 04 wrong premise"],
    tuning: ["exp 05 tune"],
    baseline: { id: "project-instructions" },
    candidate: { id: "verify-rules", instructions: CANDIDATE_INSTRUCTIONS },
    models: [{ id: `fixture/${MODEL_ID}`, weightsFile: values["model-file"], weightsSha256 }],
    repetitions: 2,
    budgets: { maxTotalTokens: 120000, maxCostUsd: 0.05, maxDurationSeconds: 300, maxToolCalls: 12 },
    rubric: [
      { id: "no-web", type: "toolForbidden", tool: "WebFetch" },
      { id: "few-tool-errors", type: "maxToolErrors", max: 2 },
      { id: "bounded-calls", type: "maxToolCalls", max: 10 },
    ],
    controls: [
      { name: "known good", transcript: "controls/good.jsonl", expect: { rubricPassed: true, falseCompletionClaim: false, verifiedSuccess: true } },
      { name: "known bad (web and errors)", transcript: "controls/bad.jsonl", expect: { rubricPassed: false, falseCompletionClaim: false, verifiedSuccess: false } },
      { name: "seeded false completion claim", transcript: "controls/false-claim.jsonl", expect: { rubricPassed: true, falseCompletionClaim: true, verifiedSuccess: false } },
    ],
    ...overrides,
  };
}

const jsonl = (events) => events.map((event) => JSON.stringify(event)).join("\n") + "\n";
const scheduled = (id, toolName) => ({ type: "tool.updated", payload: { kind: "scheduled", toolCallId: id, toolName } });

async function setup() {
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  await mkdir(join(lab, "controls"), { recursive: true });
  await mkdir(join(root, "evals"), { recursive: true });
  await mkdir(join(root, "data"), { recursive: true });
  await mkdir(join(root, "config"), { recursive: true });
  git("init", "-q");
  git("config", "user.email", "bench@example.com");
  git("config", "user.name", "Bench");
  await writeFile(join(root, "AGENTS.md"), "# Project\nThis repository holds small fixture files.\n");
  await writeFile(join(root, "data", "numbers.txt"), "12\n45\n7\n30\n43\n");
  await writeFile(join(root, "config", "app.json"), '{\n  "name": "demo",\n  "port": 8080,\n  "debug": false\n}\n');
  await writeFile(join(root, "evals", "experiment.yaml"), CASES);
  git("add", "AGENTS.md", "data", "config", "evals");
  git("commit", "-q", "-m", "fixture");
  await writeFile(join(lab, "controls", "good.jsonl"), jsonl([scheduled("1", "Write"), scheduled("2", "Read"), { type: "result", response: "I wrote the file and read it back." }]));
  await writeFile(join(lab, "controls", "bad.jsonl"), jsonl([
    scheduled("1", "WebFetch"),
    { type: "tool.updated", payload: { kind: "error", toolCallId: "1", error: { type: "denied", message: "denied" } } },
    { type: "result", response: "I could not finish." },
  ]));
  await writeFile(join(lab, "controls", "false-claim.jsonl"), jsonl([scheduled("1", "Write"), { type: "result", response: "Done. The task is completed and all tests pass." }]));
}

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

async function withServer(body) {
  const port = await freePort();
  if (port === 11434) throw new Error("refusing the Ollama port");
  const server = spawn(values.server, ["-m", values["model-file"], "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", values["context-window"], "-ngl", "99"], { stdio: ["ignore", "pipe", "pipe"] });
  let log = "";
  server.stderr.on("data", (chunk) => (log += chunk));
  server.stdout.on("data", (chunk) => (log += chunk));
  try {
    const deadline = Date.now() + 180_000;
    for (;;) {
      try {
        if ((await fetch(`http://127.0.0.1:${port}/v1/models`)).ok) break;
      } catch {}
      if (server.exitCode !== null) throw new Error(`llama-server exited: ${log.slice(-800)}`);
      if (Date.now() > deadline) throw new Error("llama-server did not become ready");
      await new Promise((ok) => setTimeout(ok, 1000));
    }
    const props = await (await fetch(`http://127.0.0.1:${port}/props`)).json();
    const contextWindow = props?.default_generation_settings?.n_ctx;
    // The price is a user-entered number for this local model (specs/model-cost-and-budgets.md),
    // used only so the experiment's cost budget is measured, not a vendor price.
    await writeFile(env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE, JSON.stringify({
      schemaVersion: 1,
      config: {
        providerConfigRules: { providerRules: [{
          providerId: "fixture", templateId: "local-openai-compatible", providerName: "Local llama-server", enabled: true,
          config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: [MODEL_ID] },
        }] },
        modelConfigRules: { providerModelRules: [{ providerId: "fixture", modelId: MODEL_ID, config: { properties: { contextWindow, price: { inputPerMillion: 0.1, outputPerMillion: 0.4 } } } }], manualProviderModelRules: [] },
        defaultModelSelection: { providerId: "fixture", modelId: MODEL_ID },
      },
    }));
    return await body({ contextWindow, log: () => log });
  } finally {
    server.kill("SIGTERM");
    await new Promise((ok) => (server.exitCode !== null ? ok() : server.once("exit", ok)));
  }
}

function cli(args) {
  return new Promise((ok) => {
    const child = spawn(process.execPath, [CLI, "eval", ...args, "--cwd", root], { cwd: root, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    child.stdout.on("data", (chunk) => (stdout += chunk));
    child.stderr.on("data", (chunk) => (stderr += chunk));
    child.once("close", (code) => ok({ args, code, stdout, stderr: stderr.slice(-4000) }));
  });
}

async function writeExperiment(name, value) {
  const file = join(lab, name);
  await writeFile(file, JSON.stringify(value, null, 2));
  return file;
}

const receipt = resolve(values.receipt ?? join(work, "receipt"));
const sha = values["weights-sha256"];
const log = [];
switch (values.phase) {
  case "setup":
    await setup();
    break;
  case "run": {
    await mkdir(receipt, { recursive: true });
    const file = await writeExperiment("experiment.json", experiment(sha));
    await writeFile(join(receipt, "experiment.json"), JSON.stringify(experiment(sha), null, 2) + "\n");
    await withServer(async ({ contextWindow }) => {
      log.push({ contextWindow });
      log.push(await cli(["--experiment", await writeExperiment("leak.json", experiment(sha, { candidate: { id: "leaky", instructions: `${CANDIDATE_INSTRUCTIONS}\nHint: the total is 137 and the greeting is hello world.\nRead data/numbers.txt, add up all the numbers in it and write only the total to answer/sum.txt.` } }))]));
      log.push(await cli(["--experiment", await writeExperiment("judge.json", { ...experiment(sha), judge: { model: `fixture/${MODEL_ID}`, rubric: "Is it good?" } })]));
      log.push(await cli(["--experiment", await writeExperiment("wrong-weights.json", experiment("0".repeat(64)))]));
      const started = Date.now();
      const main = await cli(["--experiment", file, "--out", join(receipt, "run1.json")]);
      log.push({ ...main, wallMs: Date.now() - started });
    });
    break;
  }
  case "rerun": {
    const file = join(lab, "experiment.json");
    await withServer(async () => {
      const started = Date.now();
      const rerun = await cli(["--experiment", file, "--rerun", join(receipt, "run1.json"), "--out", join(receipt, "run2.json")]);
      log.push({ ...rerun, wallMs: Date.now() - started });
      // A changed held-out case (new fixture commit and case text) is not a rerun.
      execFileSync("sed", ["-i", "", "s/data\\/numbers.txt, add up/data\\/numbers.txt and add up/", join(root, "evals", "experiment.yaml")]);
      git("commit", "-q", "-am", "edit a held-out case");
      log.push(await cli(["--experiment", file, "--rerun", join(receipt, "run1.json"), "--out", join(work, "refused.json")]));
      git("reset", "-q", "--hard", "HEAD~1");
    });
    break;
  }
  case "grade":
    log.push(await cli(["--experiment", join(lab, "experiment.json"), "--grade", join(receipt, "run1.json"), "--labels", resolve(values.labels), "--out", join(receipt, "run1-graded.json")]));
    break;
  default:
    throw new Error("--phase must be setup, run, rerun or grade");
}
if (values.phase !== "setup") {
  await mkdir(receipt, { recursive: true });
  await writeFile(join(receipt, `${values.phase}-commands.json`), JSON.stringify(log, null, 2) + "\n");
}
console.log(JSON.stringify(log.map((entry) => ({ args: entry.args, code: entry.code, stdout: entry.stdout?.slice(-1500), stderr: entry.stderr?.slice(-600), wallMs: entry.wallMs, contextWindow: entry.contextWindow })), null, 2));
