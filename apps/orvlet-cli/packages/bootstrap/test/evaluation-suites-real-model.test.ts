// Run with (opt-in; loads a real local model, takes minutes):
//   ORVLET_ENGINE_TEST_MODEL_HOME=<home with the cached model> \
//   [ORVLET_ENGINE_EXECUTABLE=<orvlet-engine>] [ORVLET_CLI_BIN=<orvlet.cjs>] \
//   [ORVLET_EVAL_REAL_MODEL=mlx-community/Qwen3-8B-4bit] [ORVLET_EVAL_REAL_RECEIPT=<out.json>] \
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/evaluation-suites-real-model.test.ts
// The AIME-style suite through the production `orvlet eval` CLI and headless agent against a REAL
// local model served by the native Orvlet Engine (specs/evaluations.md, "Real-model run"). The CLI's
// provider names the real model id; a header-only loopback relay adds the engine's bearer token and
// forwards bodies and streams unchanged; nothing is scripted. Two control cases on committed files
// prove the scoring independently of the model. Accuracy is reported, never assumed.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer, request as httpRequest, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { AIME_STYLE_SUITE, renderEvaluationSuiteYaml, type EvaluationSuite } from "@orvlet/shared/evaluation-suites";
import { startOrvletEngineProcess } from "../../../../../packages/desktop/src/main/orvletEngineProcess.ts";
import { createAcpHome } from "./acp-harness.ts";

const home = process.env.ORVLET_ENGINE_TEST_MODEL_HOME;
const repo = resolve(import.meta.dirname, "../../../../..");
const engineExecutable = process.env.ORVLET_ENGINE_EXECUTABLE ?? join(repo, "packages/desktop/native/orvlet-engine/.build/release/orvlet-engine");
const cli = process.env.ORVLET_CLI_BIN ?? join(repo, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const modelId = process.env.ORVLET_EVAL_REAL_MODEL ?? "mlx-community/Qwen3-8B-4bit";
const skip = !home ? "set ORVLET_ENGINE_TEST_MODEL_HOME" : !existsSync(engineExecutable) ? `no engine at ${engineExecutable}` : !existsSync(cli) ? `no CLI at ${cli}` : false;

const DETERMINATE = ["passed", "failed", "timeout"];
const LEAVE_FILES = "Reply with the single word OK. Do not create, edit, move or delete any file.";
/** Scoring controls: committed files the agent is told not to touch. */
const CONTROLS = {
  id: "aime-style",
  title: "Scoring controls",
  description: "Known-correct and known-wrong answers on committed files.",
  cases: [
    { name: "control right answer", prompt: LEAVE_FILES, timeout: 300, assertions: [{ type: "fileContains", path: "control/right.txt", pattern: "^\\s*0*401\\s*$" }] },
    { name: "control wrong answer", prompt: LEAVE_FILES, timeout: 300, assertions: [{ type: "fileContains", path: "control/wrong.txt", pattern: "^\\s*0*401\\s*$" }] },
  ],
} as EvaluationSuite;

/** Forwards every request to the engine byte for byte, adding only `Authorization: Bearer`. */
async function headerRelay(enginePort: number, token: string): Promise<{ server: Server; port: number; requests: string[] }> {
  const requests: string[] = [];
  const server = createServer((req, res) => {
    requests.push(`${req.method} ${req.url}`);
    const headers = { ...req.headers, host: `127.0.0.1:${enginePort}`, authorization: `Bearer ${token}` };
    const upstream = httpRequest({ host: "127.0.0.1", port: enginePort, path: req.url, method: req.method, headers }, (reply) => {
      res.writeHead(reply.statusCode ?? 502, reply.headers);
      reply.pipe(res);
    });
    upstream.on("error", () => res.writeHead(502).end());
    req.pipe(upstream);
  });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", () => done()));
  return { server, port: (server.address() as AddressInfo).port, requests };
}

function runCli(args: string[], cwd: string, env: NodeJS.ProcessEnv): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [cli, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  return new Promise((done, fail) => {
    child.once("error", fail);
    child.once("close", (exitCode) => done({ exitCode, stdout, stderr }));
  });
}

test(`AIME-style suite runs through the real eval CLI against ${modelId}`, { skip, timeout: 3 * 60 * 60_000 }, async (t) => {
  const state = await mkdtemp(join(tmpdir(), "orvlet-aime-real-"));
  t.after(() => rm(state, { recursive: true, force: true }));
  const token = randomBytes(32).toString("hex");
  const engine = await startOrvletEngineProcess({
    executablePath: engineExecutable,
    token,
    engineOptions: { home: home!, stateDirectory: state, promptReuse: true, idleUnloadSeconds: 0 },
    logger: { info() {}, warn() {} },
    startTimeoutMs: 30_000,
  });
  t.after(() => engine.stop());
  const models = (await engine.request("listModels")) as { id: string }[];
  const model = models.find((candidate) => candidate.id === modelId || candidate.id.startsWith(`${modelId}/`))?.id;
  assert.ok(model, `cached model ${modelId} is required`);
  await engine.request("load", { model });

  // A headless CLI keeps a provider key only in the OS credential store, and a key helper is resolved
  // by a Local Host, so neither can carry the engine token here without touching the user's keychain.
  // The relay therefore only adds the bearer header: the body, path, model id and response stream
  // pass through unchanged.
  const relay = await headerRelay(engine.port, token);
  t.after(() => new Promise<void>((done) => relay.server.close(() => done())));
  const acp = await createAcpHome(relay.port);
  t.after(() => acp.cleanup());
  const personal = acp.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
  const providerConfig = JSON.parse(await readFile(personal, "utf8"));
  const rule = providerConfig.config.providerConfigRules.providerRules[0];
  rule.config.personalModelIds = [model];
  providerConfig.config.defaultModelSelection = { providerId: "fixture", modelId: model };
  await writeFile(personal, JSON.stringify(providerConfig));

  const root = join(acp.home, "repo");
  await mkdir(join(root, ".orvlet", "evals"), { recursive: true });
  await mkdir(join(root, "control"), { recursive: true });
  await writeFile(join(root, "control", "right.txt"), "401\n");
  await writeFile(join(root, "control", "wrong.txt"), "400\n");
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  await writeFile(join(root, ".orvlet", "evals", "aime-style.yaml"), renderEvaluationSuiteYaml(AIME_STYLE_SUITE));
  await writeFile(join(root, ".orvlet", "evals", "scoring-controls.yaml"), renderEvaluationSuiteYaml(CONTROLS));
  git("add", "-A");
  git("commit", "-q", "-m", "AIME-style suite and scoring controls");

  const started = Date.now();
  const run = await runCli(["eval", "--cwd", root, "--model", `fixture/${model}`, "--run-id", "aime-real-model", "--json"], root, acp.env);
  const lines = run.stdout.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
  const results = lines.filter((line) => line.type === "result").map((line) => line.result as Record<string, any>);
  const aime = results.filter((result) => String(result.caseName).startsWith("aime-style "));
  const control = (name: string) => results.find((result) => result.caseName === name);
  const summary = {
    model,
    engine: "orvlet-engine (native MLX), direct loopback provider",
    suite: "aime-style",
    passed: aime.filter((result) => result.status === "passed").length,
    total: aime.length,
    statuses: Object.fromEntries(DETERMINATE.concat("error", "cancelled").map((status) => [status, aime.filter((result) => result.status === status).length])),
    seconds: Math.round((Date.now() - started) / 1000),
    controls: ["control right answer", "control wrong answer"].map((name) => ({ name, status: control(name)?.status ?? null, assertions: control(name)?.assertions ?? null })),
    cases: aime.map((result) => ({
      name: result.caseName,
      model: result.model,
      status: result.status,
      error: result.error ?? null,
      durationMs: result.durationMs,
      totalTokens: result.totalTokens,
      assertions: (result.assertions as { passed: boolean; detail?: string }[]).map((a) => ({ passed: a.passed, detail: a.detail?.slice(0, 300) ?? null })),
    })),
  };
  t.diagnostic(JSON.stringify(summary));
  if (process.env.ORVLET_EVAL_REAL_RECEIPT) await writeFile(process.env.ORVLET_EVAL_REAL_RECEIPT, `${JSON.stringify(summary, null, 2)}\n`);

  assert.equal(results.length, 12, `${run.stderr}\n${run.stdout.slice(0, 4000)}`);
  assert.ok(relay.requests.some((line) => line === "POST /v1/chat/completions"), "the agent's model calls reached the engine");
  assert.deepEqual(aime.map((result) => result.caseName).sort(), AIME_STYLE_SUITE.cases.map((entry) => entry.name).sort());
  for (const result of results) {
    assert.equal(result.model, `fixture/${model}`, `${result.caseName} ran on the real model`);
    assert.ok(result.sessionId && result.transcriptPath, `${result.caseName} left no headless run evidence`);
    assert.ok(DETERMINATE.includes(result.status), `${result.caseName} ended ${result.status}: ${result.error ?? ""}`);
    if (result.status !== "timeout") {
      const allPassed = (result.assertions as { passed: boolean }[]).every((assertion) => assertion.passed);
      assert.equal(result.assertions.length > 0, true, `${result.caseName} ran its assertions`);
      assert.equal(result.status === "passed", allPassed, `${result.caseName}: status agrees with its assertions`);
    }
  }
  // Scoring, independent of the model: a known-correct answer passes and a known-wrong one fails.
  assert.equal(control("control right answer")?.status, "passed", JSON.stringify(control("control right answer")));
  assert.equal(control("control wrong answer")?.status, "failed", JSON.stringify(control("control wrong answer")));
  assert.equal(control("control wrong answer")?.assertions[0]?.detail, "The pattern did not match.");
  // The CLI's exit code agrees: 0 only when every result passed.
  assert.equal(run.exitCode, results.every((result) => result.status === "passed") ? 0 : 1);
});
