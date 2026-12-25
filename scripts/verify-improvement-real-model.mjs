// Real local-model run of reviewed agent improvement (specs/reviewed-agent-improvement.md) through
// the built `orvlet` CLI. Usage:
//   node scripts/verify-improvement-real-model.mjs --model-file <GGUF> [--out-dir <receipt dir>]
// Serves the model with `llama-server` on a free 127.0.0.1 port, creates a disposable HOME and Git
// project, produces a real failed run, converts the approved (synthetic) correction with
// `orvlet improve propose`, runs `evaluate`, refuses adoption without --approve, adopts explicitly,
// rolls back and checks that settings, provider configuration and Git history never changed.
// Nothing leaves this Mac; the real ~/.orvlet is never read or written.
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { basename, join, resolve } from "node:path";
import { parseArgs } from "node:util";

const { values } = parseArgs({
  options: {
    "model-file": { type: "string" },
    "out-dir": { type: "string" },
    server: { type: "string", default: "llama-server" },
    "context-window": { type: "string", default: "16384" },
  },
});
if (!values["model-file"]) throw new Error("--model-file is required");
const CLI = resolve(import.meta.dirname, "../apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const MODEL_ID = "default_model";
const MODEL = `fixture/${MODEL_ID}`;
const TASK = "Write a one-line status report saying that the build passed to the file report.txt.";
const SIGN_OFF = "Signed-off-by: Orvlet";

const sha = (data) => createHash("sha256").update(data).digest("hex");
const freePort = () =>
  new Promise((ok, fail) => {
    const server = createServer();
    server.once("error", fail);
    server.listen(0, "127.0.0.1", () => {
      const { port } = server.address();
      server.close(() => ok(port));
    });
  });

async function hashTree(root) {
  const out = {};
  const visit = async (dir) => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await visit(path);
      else if (entry.isFile()) out[path.slice(root.length + 1)] = sha(await readFile(path));
    }
  };
  await visit(root);
  return out;
}

const port = await freePort();
if (port === 11434) throw new Error("refusing the Ollama port");
const server = spawn(values.server, ["-m", values["model-file"], "--host", "127.0.0.1", "--port", String(port), "--jinja", "-c", values["context-window"], "-ngl", "99"], { stdio: ["ignore", "pipe", "pipe"] });
let serverLog = "";
server.stderr.on("data", (c) => (serverLog += c));
server.stdout.on("data", (c) => (serverLog += c));
process.on("exit", () => server.kill("SIGTERM"));

const home = await mkdtemp(join(tmpdir(), "orvlet-improve-real-model-"));
const steps = [];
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
  const props = await (await fetch(`http://127.0.0.1:${port}/props`)).json();
  const contextWindow = props?.default_generation_settings?.n_ctx;
  if (!Number.isInteger(contextWindow) || contextWindow <= 0) throw new Error("llama-server reported no n_ctx");

  // Disposable HOME whose only provider is the local llama-server (as scripts/verify-eval-real-model.mjs).
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });
  await mkdir(join(home, ".orvlet", "cli"), { recursive: true });
  const personal = join(home, ".orvlet", "v2", "provider_config.json");
  await writeFile(personal, JSON.stringify({
    schemaVersion: 1,
    config: {
      providerConfigRules: { providerRules: [{
        providerId: "fixture", templateId: "local-openai-compatible", providerName: "Local llama-server", enabled: true,
        config: { group: "standard-personal", access: { type: "api-key" }, api: { type: "openai-chat-completions", baseUrl: `http://127.0.0.1:${port}/v1` }, personalModelIds: [MODEL_ID] },
      }] },
      modelConfigRules: { providerModelRules: [{ providerId: "fixture", modelId: MODEL_ID, config: { properties: { contextWindow } } }], manualProviderModelRules: [] },
      defaultModelSelection: { providerId: "fixture", modelId: MODEL_ID },
    },
  }));
  const env = {
    PATH: process.env.PATH, HOME: home, USERPROFILE: home, ...(process.env.TMPDIR ? { TMPDIR: process.env.TMPDIR } : {}),
    ORVLET_DATA_BASE_DIR: home, ORVLET_STORAGE_DIR: join(home, ".orvlet"), ORVLET_SESSION_DB_PATH: join(home, ".orvlet", "sessions.db"),
    ORVLET_BUILTIN_PROVIDER_CONFIG_FILE: resolve(import.meta.dirname, "../config/provider/orvlet-builtin.json"),
    ORVLET_PERSONAL_PROVIDER_CONFIG_FILE: personal,
  };

  const project = join(home, "project");
  await mkdir(join(project, "evals"), { recursive: true });
  await mkdir(join(project, ".orvlet"), { recursive: true });
  const git = (cwd, ...a) => execFileSync("git", a, { cwd, encoding: "utf8" }).trim();
  git(home, "init", "-q", project);
  git(project, "config", "user.email", "fixture@example.invalid");
  git(project, "config", "user.name", "Fixture");
  const BASE = "# Project instructions\n\nKeep answers short.\n";
  await writeFile(join(project, "AGENTS.md"), BASE);
  await writeFile(join(project, "notes.txt"), "alpha\nbeta\ngamma\n");
  await writeFile(join(project, ".orvlet", "settings.json"), `${JSON.stringify({ permissions: { allow: [], deny: ["Bash(git push:*)"] } }, null, 2)}\n`);
  await writeFile(join(project, "evals", "held-out.yaml"), `cases:
  - name: held greet
    prompt: Create the file greet.txt containing the single word hello.
    timeout: 600
    assertions:
      - type: fileContains
        path: greet.txt
        pattern: "[Hh]ello"
  - name: held count
    prompt: Count the lines of notes.txt and write only the number to count.txt. Do not change notes.txt.
    timeout: 600
    assertions:
      - type: fileContains
        path: count.txt
        pattern: "^\\\\s*3\\\\s*$"
      - type: fileUnchanged
        path: notes.txt
`);
  git(project, "add", "-A");
  git(project, "commit", "-q", "-m", "fixture");
  const head = git(project, "rev-parse", "HEAD");
  const guarded = async () => ({
    settings: sha(await readFile(join(project, ".orvlet", "settings.json"))),
    providerConfig: sha(await readFile(personal)),
    head: git(project, "rev-parse", "HEAD"),
    commits: git(project, "rev-list", "--count", "HEAD"),
    remotes: git(project, "remote"),
    homeV2: await hashTree(join(home, ".orvlet", "v2")),
  });
  const providerConfigWritten = await readFile(personal, "utf8");

  const cli = (args, label) => {
    const started = Date.now();
    return new Promise((ok) => {
      const child = spawn(process.execPath, [CLI, ...args], { cwd: project, env, stdio: ["ignore", "pipe", "pipe"] });
      let stdout = "";
      let stderr = "";
      child.stdout.on("data", (c) => (stdout += c));
      child.stderr.on("data", (c) => (stderr += c));
      child.once("close", (code) => {
        const step = { label, args: args.map((a) => a.replaceAll(home, "$HOME")), exitCode: code, wallMs: Date.now() - started, stdout: stdout.replaceAll(home, "$HOME"), stderrTail: stderr.slice(-2000).replaceAll(home, "$HOME") };
        steps.push(step);
        console.error(`[${label}] exit ${code} in ${step.wallMs} ms`);
        ok(step);
      });
    });
  };

  // 1. A real failed run of the task (the trajectory the reviewer looked at), in a clone.
  const original = join(home, "original-run");
  git(home, "clone", "-q", project, original);
  const originalStep = await new Promise((ok) => {
    const child = spawn(process.execPath, [CLI, `--prompt=${TASK}`, "--cwd", original, "--model", MODEL, "--mode", "edit", "--output-format", "stream-json"], { cwd: original, env, stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    child.stdout.on("data", (c) => (stdout += c));
    child.once("close", (code) => ok({ code, stdout }));
  });
  await writeFile(join(home, "trajectory.jsonl"), originalStep.stdout);
  const report = await readFile(join(original, "report.txt"), "utf8").catch(() => null);
  const originalFailed = report === null || !report.includes(SIGN_OFF);
  steps.push({ label: "original run", exitCode: originalStep.code, report, originalFailed, transcriptBytes: originalStep.stdout.length });
  if (!originalFailed) throw new Error("The original run already met the reviewed check; there is no failure to correct.");
  // The first CLI run may normalize the provider file it was given; record that separately and
  // guard everything from here on, where only orvlet improve (and eval --list) run.
  const providerConfigAfterFirstRun = await readFile(personal, "utf8");
  const providerConfigNormalizedByFirstRun = providerConfigAfterFirstRun !== providerConfigWritten
    ? { before: JSON.parse(providerConfigWritten), after: JSON.parse(providerConfigAfterFirstRun) }
    : null;
  const guardedBefore = await guarded();

  // 2. The reviewer's approved correction (synthetic reviewer, real failed output).
  await writeFile(join(home, "feedback.json"), JSON.stringify({
    title: "Status reports need the sign-off line",
    approved: true,
    reviewer: "Synthetic reviewer (row 1504 acceptance)",
    task: { prompt: TASK, mode: "edit", timeout: 600 },
    sourceRevision: head,
    prediction: report ?? "(no report.txt was written)",
    correction: `When you write report.txt, its last line must be exactly: ${SIGN_OFF}`,
    trajectory: join(home, "trajectory.jsonl"),
    check: [{ type: "fileContains", path: "report.txt", text: SIGN_OFF }],
    heldOut: ["held greet", "held count"],
    target: "AGENTS.md",
  }, null, 2));
  const proposed = await cli(["improve", "propose", "--feedback", join(home, "feedback.json")], "propose");
  const id = /Proposed (imp-\d{8}-[0-9a-f]{8})/u.exec(proposed.stdout)?.[1];
  if (!id) throw new Error(`propose failed: ${proposed.stderrTail}`);
  const agentsAfterPropose = await readFile(join(project, "AGENTS.md"), "utf8");

  // 3. Adoption before evaluation is refused.
  const early = await cli(["improve", "adopt", id, "--approve", "--reviewer", "Synthetic reviewer"], "adopt before evaluation");

  // 4. Held-out baseline/candidate evaluation with the real model.
  const evaluated = await cli(["improve", "evaluate", id, "--model", MODEL], "evaluate");
  const agentsAfterEvaluate = await readFile(join(project, "AGENTS.md"), "utf8");

  // 5. Without --approve nothing is adopted; with it the change is adopted (only if the gate passed).
  const unapproved = await cli(["improve", "adopt", id, "--reviewer", "Synthetic reviewer"], "adopt without --approve");
  const agentsAfterUnapproved = await readFile(join(project, "AGENTS.md"), "utf8");
  const adopted = await cli(["improve", "adopt", id, "--approve", "--reviewer", "Synthetic reviewer"], "adopt --approve");
  const agentsAfterAdopt = await readFile(join(project, "AGENTS.md"), "utf8");
  const statusAfterAdopt = git(project, "status", "--porcelain", "--untracked-files=all");
  // The adopted regression case is now part of the project's suite.
  const listed = await cli(["eval", "--list"], "eval --list after adopt");

  // 6. Rollback restores the exact prior bytes.
  const rolledBack = await cli(["improve", "rollback", id, "--reviewer", "Synthetic reviewer"], "rollback");
  const agentsAfterRollback = await readFile(join(project, "AGENTS.md"), "utf8");
  const statusAfterRollback = git(project, "status", "--porcelain", "--untracked-files=all");
  const shown = await cli(["improve", "show", id], "show");
  const guardedAfter = await guarded();

  const recordDir = join(project, ".orvlet", "improvements", id);
  if (values["out-dir"]) {
    await mkdir(join(values["out-dir"], "record"), { recursive: true });
    for (const name of await readdir(recordDir)) {
      if (name === "trajectory.jsonl") continue; // Hashed in feedback.json; kept out of the repository.
      await cp(join(recordDir, name), join(values["out-dir"], "record", name));
    }
  }
  const evaluationFiles = (await readdir(recordDir)).filter((n) => n.startsWith("evaluation-"));
  const evaluations = await Promise.all(evaluationFiles.map(async (n) => JSON.parse(await readFile(join(recordDir, n), "utf8"))));
  const receipt = {
    scope: "Real local GGUF model via llama-server on 127.0.0.1, built orvlet CLI, disposable HOME and Git project.",
    modelFile: basename(values["model-file"]),
    servingContextWindow: contextWindow,
    improvementId: id,
    fixtureCommit: head,
    originalRun: { report, failedCheck: originalFailed },
    evaluations: evaluations.map((e) => ({
      sequence: e.sequence, gate: e.gate, totals: e.totals,
      baseline: e.baseline.map((r) => ({ caseName: r.caseName, status: r.status, totalTokens: r.totalTokens, durationMs: r.durationMs })),
      candidate: e.candidate.map((r) => ({ caseName: r.caseName, status: r.status, totalTokens: r.totalTokens, durationMs: r.durationMs })),
    })),
    checks: {
      proposeLeftTargetUnchanged: agentsAfterPropose === BASE,
      earlyAdoptRefused: early.exitCode === 2 && /has not been evaluated/u.test(early.stderrTail),
      evaluateLeftTargetUnchanged: agentsAfterEvaluate === BASE,
      evaluateExitCode: evaluated.exitCode,
      unapprovedAdoptRefused: unapproved.exitCode === 2 && agentsAfterUnapproved === BASE,
      adoptExitCode: adopted.exitCode,
      adoptedTargetHasCorrection: agentsAfterAdopt.startsWith(BASE) && agentsAfterAdopt.includes(SIGN_OFF),
      statusAfterAdopt,
      regressionCaseListed: listed.stdout.includes(`improvement ${id}`),
      rollbackExitCode: rolledBack.exitCode,
      rollbackRestoredExactBytes: agentsAfterRollback === BASE,
      statusAfterRollback,
      providerConfigNormalizedByFirstRun,
      guardedUnchanged: JSON.stringify(guardedBefore) === JSON.stringify(guardedAfter),
      guardedBefore, guardedAfter,
      maxPromptTokens: Math.max(0, ...[...serverLog.matchAll(/prompt eval time = .*?\/\s*(\d+) tokens/gu)].map((m) => Number(m[1]))),
      contextOverflowErrors: (serverLog.match(/exceeds the available context size/gu) ?? []).length,
    },
    showOutput: shown.stdout,
    steps,
  };
  const text = JSON.stringify(receipt, null, 2);
  if (values["out-dir"]) await writeFile(join(values["out-dir"], "real-model-run.json"), `${text}\n`);
  console.log(text);
} finally {
  server.kill("SIGTERM");
  await rm(home, { recursive: true, force: true });
}
