// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/evals.test.ts
// specs/evaluations.md: case files, discovery, lanes, assertions, worktree lifecycle with a fake
// agent command (success, failure, timeout, cancellation) and stream-json usage/cost parsing.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { EvaluationCaseEntry, EvaluationJsonLine } from "@orvlet/shared/evaluations";
import { discoverEvaluationCases, parseEvaluationCaseFile } from "../src/evals/case-discovery.ts";
import { planEvaluationLanes, runEvaluation } from "../src/evals/runner.ts";
import { accumulateAgentStreamLine, emptyAgentStreamTotals } from "../src/evals/agent-run.ts";
import { resolveWorktreePath, runAssertion, runCommandAssertion } from "../src/evals/assertions.ts";

async function tempDir(t: test.TestContext, prefix: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `orvlet-evals-${prefix}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

function git(cwd: string, ...args: string[]): string {
  return execFileSync("git", args, {
    cwd,
    encoding: "utf8",
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: "Test",
      GIT_AUTHOR_EMAIL: "test@example.invalid",
      GIT_COMMITTER_NAME: "Test",
      GIT_COMMITTER_EMAIL: "test@example.invalid",
    },
  }).trim();
}

async function repo(t: test.TestContext): Promise<string> {
  const root = await tempDir(t, "repo");
  git(root, "init", "-q", "-b", "main");
  await writeFile(join(root, "package.json"), '{"name":"fixture"}\n');
  await mkdir(join(root, "src"));
  await writeFile(join(root, "src", "greet.js"), "module.exports = {};\n");
  git(root, "add", ".");
  git(root, "commit", "-q", "-m", "fixture");
  return root;
}

test("case files: single and multi-case files, validation messages", () => {
  const single = parseEvaluationCaseFile(
    "name: one\nprompt: do it\nassertions:\n  - type: fileUnchanged\n    path: a.txt\n",
    "evals/one.yaml",
  );
  assert.equal(single.cases[0]?.name, "one");
  assert.equal(single.cases[0]?.file, "evals/one.yaml");
  const multi = parseEvaluationCaseFile(
    "cases:\n  - name: a\n    prompt: x\n    assertions: [{ type: command, run: 'true' }]\n  - name: b\n    prompt: y\n    mode: plan\n    assertions: [{ type: fileContains, path: f, pattern: 'x+' }]\n",
    "evals/many.yml",
  );
  assert.deepEqual(multi.cases.map((entry) => entry.name), ["a", "b"]);
  const fullAccess = parseEvaluationCaseFile(
    "name: c\nprompt: x\nmode: yolo\nassertions: [{ type: command, run: 'true' }]\n",
    "evals/c.yaml",
  );
  assert.equal(fullAccess.cases.length, 0);
  assert.match(fullAccess.problem?.message ?? "", /mode/);
  const both = parseEvaluationCaseFile(
    "name: d\nprompt: x\nassertions: [{ type: fileContains, path: f, text: a, pattern: b }]\n",
    "evals/d.yaml",
  );
  assert.match(both.problem?.message ?? "", /exactly one of text or pattern/);
  assert.match(parseEvaluationCaseFile("name: [", "evals/e.yaml").problem?.message ?? "", /Not valid YAML/);
});

test("discovery reads both folders and skips duplicate names", async (t) => {
  const root = await tempDir(t, "discover");
  await mkdir(join(root, "evals"));
  await mkdir(join(root, ".orvlet", "evals"), { recursive: true });
  const body = (name: string) => `name: ${name}\nprompt: p\nassertions: [{ type: command, run: 'true' }]\n`;
  await writeFile(join(root, "evals", "a.yaml"), body("alpha"));
  await writeFile(join(root, "evals", "notes.txt"), "ignored");
  await writeFile(join(root, ".orvlet", "evals", "b.yml"), body("beta"));
  await writeFile(join(root, ".orvlet", "evals", "c.yaml"), body("alpha"));
  const discovery = await discoverEvaluationCases(root);
  assert.deepEqual(discovery.cases.map((entry) => entry.name), ["alpha", "beta"]);
  assert.equal(discovery.problems.length, 1);
  assert.match(discovery.problems[0]?.message ?? "", /already defined in evals\/a\.yaml/);
});

test("lanes: sequential by default; with parallel, local models share one lane", () => {
  const models = [
    { id: "ollama/q", local: true },
    { id: "llama/l", local: true },
    { id: "cloud/a", local: false },
    { id: "cloud/b", local: false },
  ];
  assert.deepEqual(planEvaluationLanes(models, false).map((lane) => lane.map((m) => m.id)), [
    ["ollama/q", "llama/l", "cloud/a", "cloud/b"],
  ]);
  assert.deepEqual(planEvaluationLanes(models, true).map((lane) => lane.map((m) => m.id)), [
    ["ollama/q", "llama/l"],
    ["cloud/a"],
    ["cloud/b"],
  ]);
});

test("stream-json totals: session id, cumulative usage and summed prices", () => {
  let totals = emptyAgentStreamTotals();
  for (const line of [
    "not json",
    JSON.stringify({ type: "model_completed", sessionId: "sess_1", payload: { cost: { providerId: "p", modelId: "m", costUsd: 0.25 } } }),
    JSON.stringify({ type: "model_completed", sessionId: "sess_1", payload: { cost: { providerId: "p", modelId: "m" } } }),
    JSON.stringify({ type: "model_completed", sessionId: "sess_1", payload: { cost: { providerId: "p", modelId: "m", costUsd: 0.5 } } }),
    JSON.stringify({ type: "result", sessionId: "sess_1", response: "done", usage: { inputTokens: 100, outputTokens: 20 }, projection: { totalTokenCount: 130 } }),
  ]) {
    totals = accumulateAgentStreamLine(totals, line);
  }
  assert.deepEqual(totals, {
    sessionId: "sess_1",
    inputTokens: 100,
    outputTokens: 20,
    totalTokens: 120,
    costUsd: 0.75,
    response: "done",
    finished: true,
    lastError: null,
  });
  const failedTurn = accumulateAgentStreamLine(
    emptyAgentStreamTotals(),
    JSON.stringify({ type: "turn.failed", payload: { error: { message: "Cannot connect to API: connect ECONNREFUSED" } } }),
  );
  assert.equal(failedTurn.lastError, "Cannot connect to API: connect ECONNREFUSED");
  const unpriced = accumulateAgentStreamLine(emptyAgentStreamTotals(), JSON.stringify({ type: "result", usage: {} }));
  assert.equal(unpriced.costUsd, null);
});

test("evaluation totals retain cumulative usage when the actual context projection is stale", () => {
  // Numeric fields from a retained genuine seven-request run; no model is launched by this test.
  const line = JSON.stringify({ type: "result", response: "done",
    usage: { source: "provider", inputTokens: 387_072, outputTokens: 802, totalTokens: 387_874 },
    projection: { totalTokenCount: 274_957 } });
  const totals = accumulateAgentStreamLine(emptyAgentStreamTotals(), line);
  assert.equal(totals.totalTokens, 387_874);
  assert.equal(totals.totalTokens, totals.inputTokens! + totals.outputTokens!);
  assert.equal(totals.costUsd, null);
});

test("evaluation total fallbacks preserve exact components, legacy projection and unknown counts", () => {
  const cases = [
    { usage: { totalTokens: 125, inputTokens: 100, outputTokens: 25 }, projection: 130, expected: 125 },
    { usage: { totalTokens: 0 }, projection: 130, expected: 0 },
    { usage: { inputTokens: 100, outputTokens: 25 }, projection: 130, expected: 125 },
    { usage: { totalTokens: -1, inputTokens: 100, outputTokens: 25 }, projection: 130, expected: 125 },
    { usage: { totalTokens: "125", inputTokens: 100, outputTokens: 25 }, projection: 130, expected: 125 },
    { usage: { totalTokens: Infinity, inputTokens: 100, outputTokens: 25 }, projection: 130, expected: 125 },
    { usage: { totalTokens: 125, inputTokens: -1, outputTokens: null }, projection: 130, expected: 125 },
    { usage: {}, projection: 130, expected: 130 },
    { usage: { inputTokens: 100 }, projection: 130, expected: 130 },
    { usage: { inputTokens: -1, outputTokens: 25 }, projection: 130, expected: 130 },
    { usage: undefined, projection: 0, expected: 0 },
    { usage: {}, projection: undefined, expected: null },
    { usage: { totalTokens: -1, inputTokens: -1, outputTokens: -1 }, projection: -1, expected: null },
    { usage: undefined, projection: "130", expected: null },
  ];
  for (const fixture of cases) {
    const totals = accumulateAgentStreamLine(emptyAgentStreamTotals(), JSON.stringify({ type: "result",
      usage: fixture.usage, projection: { totalTokenCount: fixture.projection } }));
    assert.equal(totals.totalTokens, fixture.expected);
    assert.equal(totals.costUsd, null);
  }
});

test("assertions: command, file contents, unchanged files and paths that leave the worktree", async (t) => {
  const root = await repo(t);
  const head = git(root, "rev-parse", "HEAD");
  const outside = await tempDir(t, "outside");
  await writeFile(join(outside, "secret.txt"), "x");
  await symlink(join(outside, "secret.txt"), join(root, "link.txt"));
  await writeFile(join(root, "src", "greet.js"), "module.exports = { greet: (n) => `Hello, ${n}!` };\n");
  const run = (assertion: Parameters<typeof runAssertion>[0]["assertion"]) =>
    runAssertion({ assertion, worktree: root, projectRoot: root, fixtureCommit: head, env: process.env });
  assert.equal((await run({ type: "command", run: "exit 0" })).passed, true);
  const failing = await run({ type: "command", run: "echo nope; exit 3" });
  assert.equal(failing.passed, false);
  assert.match(failing.detail ?? "", /Exit code 3\.\nnope/);
  assert.equal((await run({ type: "command", run: "sleep 5", timeout: 1 })).passed, false);
  assert.equal((await run({ type: "fileContains", path: "src/greet.js", text: "Hello" })).passed, true);
  assert.equal((await run({ type: "fileContains", path: "src/greet.js", pattern: "greet:\\s*\\(" })).passed, true);
  assert.equal((await run({ type: "fileContains", path: "missing.js", text: "x" })).detail, "The file does not exist.");
  assert.equal((await run({ type: "fileUnchanged", path: "package.json" })).passed, true);
  assert.equal((await run({ type: "fileUnchanged", path: "src/greet.js" })).detail, "The file was changed.");
  assert.equal((await run({ type: "fileUnchanged", path: "never.txt" })).passed, true);
  assert.equal((await run({ type: "fileContains", path: "../x", text: "x" })).detail, "The path leaves the worktree.");
  assert.equal((await run({ type: "fileContains", path: "link.txt", text: "x" })).detail, "The path leaves the worktree.");
  assert.equal(await resolveWorktreePath(root, "/etc/passwd"), null);
});

const FAKE_AGENT = `
const fs = require("node:fs");
const mode = process.argv[1];
if (mode === "hang") {
  setInterval(() => {}, 1000);
} else if (mode === "crash") {
  process.stderr.write("model unreachable\\n");
  process.exit(4);
} else {
  if (mode === "write") fs.writeFileSync("src/greet.js", "module.exports = { greet: (n) => 'Hello, ' + n + '!' };\\n");
  console.log(JSON.stringify({ type: "model_completed", sessionId: "sess_fake", payload: { cost: { providerId: "p", modelId: "m", costUsd: 0.01 } } }));
  console.log(JSON.stringify({ type: "result", sessionId: "sess_fake", response: "ok", usage: { inputTokens: 10, outputTokens: 5 }, projection: { totalTokenCount: 15 } }));
}
`;

async function runWithFakeAgent(
  t: test.TestContext,
  behaviors: Record<string, string>,
  cases: EvaluationCaseEntry[],
  signal?: AbortSignal,
  worktreeRoot?: string,
) {
  const root = await repo(t);
  const storage = await tempDir(t, "storage");
  const lines: EvaluationJsonLine[] = [];
  const outcome = await runEvaluation({
    projectRoot: root,
    cases,
    models: Object.keys(behaviors).map((id) => ({ id, local: true })),
    parallel: false,
    storageRoot: storage,
    ...(worktreeRoot ? { worktreeRoot } : {}),
    buildAgentCommand: ({ model }) => ({ file: process.execPath, args: ["-e", FAKE_AGENT, behaviors[model.id]!] }),
    onLine: (line) => lines.push(line),
    ...(signal ? { signal } : {}),
  });
  return { root, storage, lines, outcome };
}

const GREET_CASE: EvaluationCaseEntry = {
  name: "greet",
  file: "evals/greet.yaml",
  prompt: "Add greet",
  timeout: 10,
  assertions: [
    { type: "command", run: "node -e \"process.exit(require('./src/greet.js').greet('A') === 'Hello, A!' ? 0 : 1)\"" },
    { type: "fileUnchanged", path: "package.json" },
  ],
};

test("a run: pass, fail, error; every worktree is removed and transcripts are kept", async (t) => {
  const { root, storage, lines, outcome } = await runWithFakeAgent(
    t,
    { "local/writes": "write", "local/idle": "noop", "local/broken": "crash" },
    [GREET_CASE],
  );
  assert.deepEqual(
    outcome.results.map((result) => [result.model, result.status]),
    [
      ["local/writes", "passed"],
      ["local/idle", "failed"],
      ["local/broken", "error"],
    ],
  );
  const passed = outcome.results[0]!;
  assert.equal(passed.sessionId, "sess_fake");
  assert.equal(passed.totalTokens, 15);
  assert.equal(passed.costUsd, 0.01);
  assert.match(await readFile(passed.transcriptPath!, "utf8"), /"type":"result"/);
  assert.match(outcome.results[2]!.error ?? "", /model unreachable/);
  assert.deepEqual(lines.map((line) => line.type), [
    "run-started",
    "case-started",
    "result",
    "case-started",
    "result",
    "case-started",
    "result",
    "run-finished",
  ]);
  // Worktrees are gone and Git forgot them; the project's own tree is untouched.
  await assert.rejects(readdir(join(storage, "eval-worktrees", outcome.runId)));
  assert.equal(git(root, "worktree", "list", "--porcelain").split("\n").filter((l) => l.startsWith("worktree ")).length, 1);
  assert.equal(await readFile(join(root, "src", "greet.js"), "utf8"), "module.exports = {};\n");
});

test("worktrees may use a separate root while transcripts remain in CLI storage", async (t) => {
  const worktreeRoot = await tempDir(t, "external-worktrees");
  const { storage, outcome } = await runWithFakeAgent(
    t,
    { "local/writes": "write" },
    [GREET_CASE],
    undefined,
    worktreeRoot,
  );
  const result = outcome.results[0]!;
  assert.equal(result.status, "passed");
  assert.equal(result.transcriptPath?.startsWith(join(storage, "evals", "transcripts")), true);
  await readFile(result.transcriptPath!, "utf8");
  await assert.rejects(readdir(join(worktreeRoot, "eval-worktrees", outcome.runId)));
});

test("timeouts and cancellation stop the agent's process group and still clean up", async (t) => {
  const timed = await runWithFakeAgent(t, { "local/hang": "hang" }, [{ ...GREET_CASE, timeout: 1 }]);
  assert.equal(timed.outcome.results[0]?.status, "timeout");
  await assert.rejects(readdir(join(timed.storage, "eval-worktrees", timed.outcome.runId)));

  const abort = new AbortController();
  setTimeout(() => abort.abort(), 500).unref();
  const cancelled = await runWithFakeAgent(t, { "local/hang": "hang", "local/next": "write" }, [GREET_CASE], abort.signal);
  assert.deepEqual(cancelled.outcome.results.map((result) => result.status), ["cancelled", "cancelled"]);
  assert.equal(cancelled.outcome.cancelled, true);
  await assert.rejects(readdir(join(cancelled.storage, "eval-worktrees", cancelled.outcome.runId)));
});

test("an unknown fixture fails the case without creating a worktree", async (t) => {
  const { outcome, storage } = await runWithFakeAgent(t, { "local/writes": "write" }, [
    { ...GREET_CASE, fixture: "no-such-branch" },
  ]);
  assert.equal(outcome.results[0]?.status, "error");
  assert.match(outcome.results[0]?.error ?? "", /not a commit of this repository/);
  await assert.rejects(readdir(join(storage, "eval-worktrees", outcome.runId)));
});

test("a command assertion of an already stopped run ends at once", { skip: process.platform === "win32" }, async () => {
  const worktree = await mkdtemp(join(tmpdir(), "orvlet-eval-stopped-"));
  try {
    const controller = new AbortController();
    controller.abort();
    const started = Date.now();
    const result = await runCommandAssertion({
      worktree,
      command: "sleep 5",
      timeoutSeconds: 30,
      env: process.env,
      signal: controller.signal,
    });
    assert.equal(result.passed, false);
    assert.ok(Date.now() - started < 3_000, `took ${Date.now() - started} ms`);
  } finally {
    await rm(worktree, { recursive: true, force: true });
  }
});

test("assertions run one after another in file order", async (t) => {
  const { outcome } = await runWithFakeAgent(t, { "local/idle": "noop" }, [
    {
      name: "ordered",
      file: "evals/ordered.yaml",
      prompt: "Nothing",
      timeout: 10,
      assertions: [
        // The first check is slow and creates a file the second check needs.
        { type: "command", run: "node -e \"setTimeout(() => require('fs').writeFileSync('built.txt', 'ok'), 300)\"" },
        { type: "fileContains", path: "built.txt", text: "ok" },
        { type: "command", run: "node -e \"process.exit(require('fs').readFileSync('built.txt','utf8') === 'ok' ? 0 : 1)\"" },
      ],
    },
  ]);
  const result = outcome.results[0]!;
  assert.equal(result.status, "passed", JSON.stringify(result.assertions));
  assert.deepEqual(result.assertions.map((check) => check.passed), [true, true, true]);
});
