// Row 2443: an agent defined in a file (tools + instructions) runs against a saved eval case
// through the production `orvlet eval` CLI and headless agent. The model is a scripted local
// OpenAI-compatible fixture (labelled); the eval runner, agent profile, Write tool, worktree and
// assertions are the real product paths.
// Run with:
//   ORVLET_EVAL_AGENT_RECEIPT=<out.json> \
//   pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/eval-agent-profile-fake-model.row2443.test.ts
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test from "node:test";
import { createAcpHome, startFakeModel } from "./acp-harness.ts";

const repo = resolve(import.meta.dirname, "../../../../..");
const cli = process.env.ORVLET_CLI_BIN ?? join(repo, "apps/orvlet-cli/packages/cli/dist/orvlet.cjs");
const skip = !existsSync(cli) ? `no CLI at ${cli}` : false;

const PROFILE = `---
name: file-agent
description: Writes exactly one file when asked.
tools:
  - Write
---
You are a file-writing agent. Use the Write tool exactly once to create the requested file with
exactly the requested contents. Do not use any other tool. Do not explain; finish after the write.
`;

const CASE = `name: agent-profile-write
prompt: Use the Write tool to create answer.txt whose contents are exactly the word ready.
agentProfile: custom:file-agent
timeout: 120
mode: edit
assertions:
  - type: fileContains
    path: answer.txt
    text: ready
`;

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

test("a file-defined agent runs a saved eval case through the real eval CLI", { skip, timeout: 5 * 60_000 }, async (t) => {
  const model = await startFakeModel([], {
    respond: (body) => {
      const messages = (body.messages ?? []) as { role: string }[];
      const last = messages.at(-1);
      if (last?.role === "tool") return { text: ["Done."] };
      return { toolCall: { id: "call_write", name: "Write", arguments: { file_path: "answer.txt", content: "ready" } } };
    },
    respondWithoutTools: () => ({ text: ["fixture"] }),
  });
  t.after(() => model.close());
  const acp = await createAcpHome(model.port, undefined, {
    modelProperties: { promptProfile: "full", contextWindow: 200000, inputFormat: { supportsText: true } },
  });
  t.after(() => acp.cleanup());

  const root = acp.workspace;
  await mkdir(join(root, ".orvlet", "agents"), { recursive: true });
  await mkdir(join(root, ".orvlet", "evals"), { recursive: true });
  await writeFile(join(root, ".orvlet", "agents", "file-agent.md"), PROFILE);
  await writeFile(join(root, ".orvlet", "evals", "agent-profile.yaml"), CASE);
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
  git("init", "-q");
  git("config", "user.email", "test@example.com");
  git("config", "user.name", "Test");
  git("add", "-A");
  git("commit", "-q", "-m", "agent profile and saved eval case");

  const run = await runCli(
    ["eval", "--cwd", root, "--model", "fixture/fixture-model", "--run-id", "row2443-agent-profile", "--json"],
    root,
    acp.env,
  );
  const lines = run.stdout.split(/\r?\n/u).filter(Boolean).map((line) => JSON.parse(line) as Record<string, any>);
  const result = lines.find((line) => line.type === "result" && line.result?.caseName === "agent-profile-write")?.result as Record<string, any> | undefined;
  assert.ok(result, `${run.stderr}\n${run.stdout.slice(0, 4000)}`);
  const summary = {
    model: "scripted loopback OpenAI-compatible fixture (labelled)",
    case: result.caseName,
    status: result.status,
    exitCode: run.exitCode,
    agentProfile: "custom:file-agent",
    profileFile: ".orvlet/agents/file-agent.md",
    caseFile: ".orvlet/evals/agent-profile.yaml",
    sessionId: result.sessionId ?? null,
    transcriptPath: result.transcriptPath ?? null,
    assertions: (result.assertions as { passed: boolean; detail?: string }[]).map((a) => ({ passed: a.passed, detail: a.detail?.slice(0, 300) ?? null })),
    modelTurnRequests: model.turnRequests.length,
    engineRequests: [],
  };
  t.diagnostic(JSON.stringify(summary));
  if (process.env.ORVLET_EVAL_AGENT_RECEIPT) await writeFile(process.env.ORVLET_EVAL_AGENT_RECEIPT, `${JSON.stringify(summary, null, 2)}\n`);

  assert.equal(result.status, "passed", JSON.stringify(summary));
  assert.ok(result.sessionId && result.transcriptPath, "the headless run left evidence");
  assert.ok(result.assertions.every((assertion: { passed: boolean }) => assertion.passed));
  assert.equal(run.exitCode, 0);
  assert.ok(model.turnRequests.length > 0, "the eval agent reached the model");
});
