// Row 1240: the built-in benchmark suites (specs/evaluations.md, "Benchmark suites") through the
// production eval CLI and headless agent against a REAL local model — the scripted-model sibling
// is evaluation-suites-run.test.ts. Opt-in; needs an OpenAI-compatible local server (for example
// Ollama) already serving the model:
//   ORVLET_TEST_EVAL_REAL=1 ORVLET_TEST_EVAL_PORT=11435 ORVLET_TEST_EVAL_MODEL=orvlet-test-qwen30b \
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/evaluation-suites-real-model.row1240.test.ts
// Scores are whatever the model earns; the test asserts the runner completes every case with
// real session evidence and prints the recorded table.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { AIME_STYLE_SUITE, AGENTIC_TOOLS_SUITE, renderEvaluationSuiteYaml } from "@orvlet/shared/evaluation-suites";
import { createAcpHome } from "./acp-harness.ts";

const CLI = resolve(import.meta.dirname, "../../cli/dist/orvlet.cjs");
const enabled = process.env.ORVLET_TEST_EVAL_REAL === "1";
const port = Number(process.env.ORVLET_TEST_EVAL_PORT?.trim() || "11435");
const modelId = process.env.ORVLET_TEST_EVAL_MODEL?.trim() || "orvlet-test-qwen30b";

function runCli(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  return new Promise((resolvePromise, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => resolvePromise({ exitCode, stdout, stderr }));
  });
}

test("built-in suites run against a real local model through the production eval CLI", { skip: !enabled, timeout: 30 * 60_000 }, async () => {
  const home = await createAcpHome(port, undefined, { extraModelIds: [modelId] });
  const root = join(home.home, "repo");
  try {
    await mkdir(join(root, ".orvlet", "evals"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(root, ".orvlet", "evals", "aime-style.yaml"), renderEvaluationSuiteYaml(AIME_STYLE_SUITE));
    await writeFile(join(root, ".orvlet", "evals", "agentic-tools.yaml"), renderEvaluationSuiteYaml(AGENTIC_TOOLS_SUITE));
    git("add", "-A");
    git("commit", "-q", "-m", "Built-in benchmark suites");

    const run = await runCli(
      ["eval", "--cwd", root, "--model", `fixture/${modelId}`, "--run-id", "real-model-benchmark-row1240", "--json"],
      root,
      home.env,
    );
    // The eval CLI exits 1 when any case fails; a completed scored run is the success criterion here.
    assert.ok(run.exitCode === 0 || run.exitCode === 1, `eval CLI exited ${run.exitCode}: ${run.stderr}\n${run.stdout}`);
    const lines = run.stdout
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as {
        type?: string;
        passed?: number;
        total?: number;
        result?: { caseName: string; status: string; sessionId: string | null; transcriptPath: string | null };
      });
    const results = lines.filter((line) => line.type === "result").map((line) => line.result!);
    const expected = [...AIME_STYLE_SUITE.cases, ...AGENTIC_TOOLS_SUITE.cases].map((entry) => entry.name).sort();
    assert.deepEqual(results.map((result) => result.caseName).sort(), expected, run.stdout);
    for (const result of results) {
      assert.ok(result.sessionId && result.transcriptPath, `missing headless run evidence for ${result.caseName}`);
      assert.ok(["passed", "failed"].includes(result.status), `unscored case ${result.caseName}: ${result.status}`);
    }
    const finished = lines.find((line) => line.type === "run-finished");
    assert.equal(finished?.total, expected.length);
    const passedBySuite = (names: string[]) => results.filter((r) => names.includes(r.caseName) && r.status === "passed").length;
    console.log(
      `\nReal-model benchmark (fixture/${modelId} via 127.0.0.1:${port}): ` +
        `aime-style ${passedBySuite(AIME_STYLE_SUITE.cases.map((c) => c.name))}/${AIME_STYLE_SUITE.cases.length}, ` +
        `agentic-tools ${passedBySuite(AGENTIC_TOOLS_SUITE.cases.map((c) => c.name))}/${AGENTIC_TOOLS_SUITE.cases.length}\n` +
        results.map((r) => `  ${r.status.padEnd(6)} ${r.caseName}`).join("\n"),
    );
    assert.ok((finished?.passed ?? 0) >= 1, "the real model passed no case at all — inspect the transcripts before trusting this run");
  } finally {
    await home.cleanup();
  }
});
