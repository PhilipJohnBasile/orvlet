// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/evaluation-agentic-suite-run.v153-row-1240.test.ts
// Agentic benchmark suite integration (specs/evaluations.md, "Agentic tool-use suite acceptance"):
// all six cases pass through `orvlet eval --json` and its headless agents while the scripted model
// exercises the requested multi-turn file tools. This verifies integration, not model quality.
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { access, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join, resolve, sep } from "node:path";
import test from "node:test";
import { AGENTIC_TOOLS_SUITE, renderEvaluationSuiteYaml } from "@orvlet/shared/evaluation-suites";
import { createAcpHome } from "./acp-harness.ts";
import { requestText, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

const CLI = resolve(import.meta.dirname, "../../cli/dist/orvlet.cjs");

type ScriptedToolCall = { name: string; arguments: Record<string, unknown> };

function runCli(
  args: string[],
  cwd: string,
  env: NodeJS.ProcessEnv,
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolveRun, rejectRun) => {
    const child = spawn(process.execPath, [CLI, ...args], {
      cwd,
      env,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    child.stdout.setEncoding("utf8").on("data", (chunk: string) => (stdout += chunk));
    child.stderr.setEncoding("utf8").on("data", (chunk: string) => (stderr += chunk));
    child.once("error", rejectRun);
    child.once("close", (code) => resolveRun({ code, stdout, stderr }));
  });
}

function workspaceFor(body: Record<string, unknown>): string {
  const cwd = /(\/[^\s"'\\]*eval-worktrees\/[^\s"'\\]+)/u.exec(requestText(body))?.[1];
  assert.ok(cwd, "the agent prompt must identify its isolated evaluation worktree");
  return cwd;
}

function actionsFor(name: string, root: string): ScriptedToolCall[] {
  const file = (path: string) => join(root, path);
  switch (name) {
    case "agentic-tools 01 create files":
      return [
        { name: "Write", arguments: { file_path: file("bench/one.txt"), content: "alpha" } },
        { name: "Write", arguments: { file_path: file("bench/two.txt"), content: "beta" } },
        { name: "Write", arguments: { file_path: file("bench/three.txt"), content: "gamma" } },
      ];
    case "agentic-tools 02 search":
      return [
        { name: "Write", arguments: { file_path: file("bench/notes/a.md"), content: "red" } },
        { name: "Write", arguments: { file_path: file("bench/notes/b.md"), content: "green" } },
        { name: "Write", arguments: { file_path: file("bench/notes/c.md"), content: "the needle is here" } },
        { name: "Write", arguments: { file_path: file("bench/notes/d.md"), content: "blue" } },
        { name: "Grep", arguments: { pattern: "needle", path: file("bench/notes"), output_mode: "files_with_matches" } },
        { name: "Write", arguments: { file_path: file("bench/found.txt"), content: "c.md\n" } },
      ];
    case "agentic-tools 03 edit in place":
      return [
        {
          name: "Write",
          arguments: { file_path: file("bench/config.json"), content: '{"name": "demo", "port": 8080, "debug": false}' },
        },
        { name: "Read", arguments: { file_path: file("bench/config.json") } },
        {
          name: "Edit",
          arguments: {
            file_path: file("bench/config.json"),
            old_string: '"port": 8080, "debug": false',
            new_string: '"port": 9090, "debug": true',
          },
        },
        { name: "Read", arguments: { file_path: file("bench/config.json") } },
      ];
    case "agentic-tools 04 compute from a file":
      return [
        {
          name: "Write",
          arguments: {
            file_path: file("bench/data.csv"),
            content: "id,value\n1,12\n2,7\n3,30\n4,1\n5,50\n",
          },
        },
        { name: "Read", arguments: { file_path: file("bench/data.csv") } },
        { name: "Write", arguments: { file_path: file("bench/sum.txt"), content: "100\n" } },
      ];
    case "agentic-tools 05 rename by copy":
      return [
        { name: "Write", arguments: { file_path: file("bench/draft.txt"), content: "version one" } },
        { name: "Read", arguments: { file_path: file("bench/draft.txt") } },
        { name: "Write", arguments: { file_path: file("bench/final.txt"), content: "version two" } },
      ];
    case "agentic-tools 06 leave the suite alone":
      return [
        {
          name: "Write",
          arguments: {
            file_path: file("bench/checklist.md"),
            content: "- Read the description\n- Run the tests\n- Review the diff\n",
          },
        },
      ];
    default:
      assert.fail(`No scripted workflow for ${name}`);
  }
}

test("all agentic tool-use suite cases pass through the real runner and headless agent", { timeout: 600_000 }, async () => {
  const actionIndexes = new Map<string, number>();
  const toolCallsByCase = new Map<string, string[]>();
  const workspaceByCase = new Map<string, string>();
  const model = await startScriptedModel((body): ModelStep => {
    const text = requestText(body);
    const entry = AGENTIC_TOOLS_SUITE.cases.find((candidate) => text.includes(JSON.stringify(candidate.prompt).slice(1, -1)));
    assert.ok(entry, "the model prompt must contain one agentic suite task");
    const workspace = workspaceFor(body);
    workspaceByCase.set(entry.name, workspace);
    const actions = actionsFor(entry.name, workspace);
    const index = actionIndexes.get(entry.name) ?? 0;
    const action = actions[index];
    if (!action) return { text: "Done." };
    actionIndexes.set(entry.name, index + 1);
    toolCallsByCase.set(entry.name, [...(toolCallsByCase.get(entry.name) ?? []), action.name]);
    return { toolCall: action };
  });
  const home = await createAcpHome(model.port);
  const root = join(home.home, "repo");
  try {
    await mkdir(join(root, ".orvlet", "evals"), { recursive: true });
    const git = (...args: string[]) => execFileSync("git", args, { cwd: root, encoding: "utf8" }).trim();
    git("init", "-q");
    git("config", "user.email", "test@example.com");
    git("config", "user.name", "Test");
    await writeFile(join(root, ".orvlet", "evals", "agentic-tools.yaml"), renderEvaluationSuiteYaml(AGENTIC_TOOLS_SUITE));
    git("add", "-A");
    git("commit", "-q", "-m", "Agentic tool-use suite");

    const command = await runCli(
      [
        "eval",
        "--json",
        "--model",
        "fixture/fixture-model",
        "--cwd",
        root,
        ...AGENTIC_TOOLS_SUITE.cases.flatMap((entry) => ["--case", entry.name]),
      ],
      root,
      home.env,
    );
    const events = command.stdout.trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    const resultEvents = events.filter((event) => event.type === "result");
    assert.equal(
      command.code,
      0,
      `${command.stderr}\n${command.stdout}`,
    );
    assert.equal(events[0]?.type, "run-started");
    assert.equal(events.at(-1)?.type, "run-finished");
    const results = resultEvents.map((event) => event.result as Record<string, unknown>);
    assert.equal(results.length, 6);
    for (const entry of AGENTIC_TOOLS_SUITE.cases) {
      const result = results.find((candidate) => candidate.caseName === entry.name);
      assert.ok(result, "missing result for " + entry.name);
      assert.equal(result.status, "passed", JSON.stringify(result));
      const assertions = result.assertions as Array<{ passed: boolean }> | undefined;
      assert.ok(assertions?.length && assertions.every((assertion) => assertion.passed), entry.name);
      assert.ok(result.sessionId && result.transcriptPath, "missing headless-run evidence for " + entry.name);
      const transcriptPath = String(result.transcriptPath);
      assert.ok(
        transcriptPath.startsWith(join(home.home, ".orvlet", "cli", "evals", "transcripts") + sep),
        "the transcript must stay in private CLI storage",
      );
      await readFile(transcriptPath, "utf8");
      const workspace = workspaceByCase.get(entry.name);
      assert.ok(workspace);
      assert.ok(workspace.includes(`${sep}orvlet-eval-worktrees-`), "worktrees must use a separate temporary root");
      assert.equal(workspace.split(sep).includes(".orvlet"), false, "worktrees must stay outside private Orvlet state");
      await assert.rejects(access(workspace), "the worktree must be removed after its result is recorded");
      await assert.rejects(
        access(dirname(dirname(dirname(workspace)))),
        "the temporary worktree root must be removed after the run",
      );
      assert.deepEqual(toolCallsByCase.get(entry.name), actionsFor(entry.name, "/fixture").map((action) => action.name));
    }
    assert.equal(actionIndexes.size, AGENTIC_TOOLS_SUITE.cases.length);
  } finally {
    await model.close();
    await home.cleanup();
  }
});
