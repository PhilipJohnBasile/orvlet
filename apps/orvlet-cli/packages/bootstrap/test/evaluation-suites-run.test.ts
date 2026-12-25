// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/evaluation-suites-run.test.ts
// AIME suite through the production eval CLI (specs/evaluations.md, "Benchmark suites") in a
// temporary Git repository and isolated home, with a scripted OpenAI-compatible model on 127.0.0.1.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { AIME_STYLE_SUITE, renderEvaluationSuiteYaml } from "@orvlet/shared/evaluation-suites";
import { createAcpHome } from "./acp-harness.ts";
import { requestText, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

const CLI = resolve(import.meta.dirname, "../../cli/dist/orvlet.cjs");

function lastToolResultOrUser(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string }>;
  return messages.at(-1)?.role ?? "";
}

function runCli(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ exitCode: number | null; stdout: string; stderr: string }> {
  // Keep the scripted HTTP model responsive while the built CLI and its agent children run.
  const child = spawn(process.execPath, [CLI, ...args], { cwd, env, stdio: ["ignore", "pipe", "pipe"] });
  let stdout = "";
  let stderr = "";
  child.stdout.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
  child.stderr.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
  return new Promise((resolve, reject) => {
    child.once("error", reject);
    child.once("close", (exitCode) => resolve({ exitCode, stdout, stderr }));
  });
}

test("all AIME-style suite cases pass through the production eval CLI and headless agent", { timeout: 600_000 }, async () => {
  // Keep expected answers separate from suite assertions so this detects incorrect answer keys.
  const expectedAnswers: Record<string, string> = {
    "aime-style 01 multiples": "401",
    "aime-style 02 divisor sum": "546",
    "aime-style 03 power remainder": "1",
    "aime-style 04 ordered pairs": "30",
    "aime-style 05 lattice points": "317",
    "aime-style 06 trailing zeros": "105",
    "aime-style 07 subset sums": "208",
    "aime-style 08 quadratic residues": "500",
    "aime-style 09 fibonacci": "75",
    "aime-style 10 powers": "37",
  };
  assert.deepEqual(Object.keys(expectedAnswers).sort(), AIME_STYLE_SUITE.cases.map((entry) => entry.name).sort());

  const model = await startScriptedModel((body) => {
    if (lastToolResultOrUser(body) === "tool") return { text: "Done." } satisfies ModelStep;
    const text = requestText(body);
    const entry = AIME_STYLE_SUITE.cases.find((candidate) => text.includes(candidate.prompt.replaceAll("\n", "\\n")));
    if (!entry) return { text: "I cannot solve this." };
    const cwd = /(\/[^\s"'\\]*eval-worktrees\/[^\s"'\\]+)/u.exec(text)?.[1];
    const filePath = cwd ? join(cwd, "answer.txt") : "answer.txt";
    return {
      toolCall: {
        name: "Write",
        arguments: { file_path: filePath, content: `${expectedAnswers[entry.name]}\n` },
      },
    };
  });
  const home = await createAcpHome(model.port);
  const root = join(home.home, "repo");
  try {
    await mkdir(join(root, ".orvlet", "evals"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(root, ".orvlet", "evals", "aime-style.yaml"), renderEvaluationSuiteYaml(AIME_STYLE_SUITE));
    git("add", "-A");
    git("commit", "-q", "-m", "AIME-style suite");

    const run = await runCli(
      ["eval", "--cwd", root, "--model", "fixture/fixture-model", "--run-id", "aime-full-suite-test", "--json"],
      root,
      home.env,
    );
    assert.equal(run.exitCode, 0, `${run.stderr}\n${run.stdout}`);
    const lines = run.stdout
      .split(/\r?\n/u)
      .filter(Boolean)
      .map((line) => JSON.parse(line) as {
        type?: string;
        passed?: number;
        total?: number;
        result?: {
          caseName: string;
          status: string;
          assertions: Array<{ passed: boolean }>;
          sessionId: string | null;
          transcriptPath: string | null;
        };
      });
    const resultLines = lines.filter((line) => line.type === "result");
    assert.equal(resultLines.length, 10, run.stdout);
    assert.deepEqual(
      resultLines.map((line) => line.result?.caseName).sort(),
      AIME_STYLE_SUITE.cases.map((entry) => entry.name).sort(),
    );
    for (const line of resultLines) {
      const result = line.result!;
      assert.equal(result.status, "passed", JSON.stringify(result));
      assert.deepEqual(result.assertions.map((assertion) => assertion.passed), [true]);
      assert.ok(result.sessionId && result.transcriptPath, `missing headless run evidence for ${result.caseName}`);
    }
    const finished = lines.find((line) => line.type === "run-finished");
    assert.equal(finished?.passed, 10);
    assert.equal(finished?.total, 10);
  } finally {
    await model.close();
    await home.cleanup();
  }
});
