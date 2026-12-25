// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/evidence-conditioned-execution.test.ts
// specs/evidence-conditioned-execution.md: AX-1 ECLoop (arXiv:2607.28815) + Termination-Lag Auto-Checkpoint (arXiv:2611.14960).
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  InMemorySessionEventStore,
  type ExecutionPort,
  type ExecutionRequest,
  type ExecutionResult,
  type Model,
  type ModelRequest,
  type ModelTextResult,
  type SessionId,
} from "@orvlet/contracts";
import { runHardenedGit } from "@orvlet/shared/node/hardened-git";
import { AgentRuntime } from "../src/runtime/agent-runtime.ts";
import { createDenyPermissionBroker } from "../src/permission/broker.js";
import {
  ECLOOP_ENV_VAR,
  EvidenceConditionLedger,
  boundUtf8Text,
  captureWorkspaceGitDiff,
  isGitCommitCommand,
  isWorkspaceTestCommand,
  resolveEvidenceConditionedExecutionConfig,
} from "../src/runtime/evidence-conditioned-execution.ts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";

function makeScriptedExecutionPort(
  handler: (command: string, cwd: string) => { exitCode: number; stdout?: string; stderr?: string },
): ExecutionPort {
  return {
    async run(request: ExecutionRequest): Promise<ExecutionResult> {
      const now = new Date();
      // Internal runtime probes (e.g., bash-change-discovery git status) use argv mode; only shell commands hit the fixture handler.
      if (request.command.mode !== "shell") {
        return {
          status: "failed",
          exitCode: 128,
          timedOut: false,
          cancelled: false,
          durationMs: 1,
          stdout: { text: "", bytes: 0, truncated: false },
          stderr: { text: "", bytes: 0, truncated: false },
          startedAt: now,
          completedAt: now,
          resolvedCwd: request.cwd,
        };
      }
      const res = handler(request.command.command, request.cwd);
      const stdout = res.stdout ?? "";
      const stderr = res.stderr ?? "";
      return {
        status: res.exitCode === 0 ? "completed" : "failed",
        exitCode: res.exitCode,
        timedOut: false,
        cancelled: false,
        durationMs: 5,
        stdout: { text: stdout, bytes: Buffer.byteLength(stdout, "utf8"), truncated: false },
        stderr: { text: stderr, bytes: Buffer.byteLength(stderr, "utf8"), truncated: false },
        startedAt: now,
        completedAt: now,
        resolvedCwd: request.cwd,
      };
    },
  } as unknown as ExecutionPort;
}

function makeScriptedModel(
  steps: ReadonlyArray<(request: ModelRequest, stepIndex: number) => ModelTextResult>,
  options: { offerApplyPatch?: boolean } = {},
): { model: Model; requests: ModelRequest[] } {
  const requests: ModelRequest[] = [];
  let index = 0;
  const model = {
    providerId: "fixture",
    modelId: "ecloop-scripted",
    options: {},
    promptProfile: "full",
    properties: {
      contextWindow: 131072,
      supportsToolCall: true,
      supportsMidConversationSystem: false,
      inputFormat: { supportsImage: false },
      outputFormat: {},
      ...(options.offerApplyPatch ? { requestControls: { nativeTools: ["apply_patch"] } } : {}),
    },
    optionSpecs: { maxOutputTokens: { max: 2048 }, reasoningLevel: { values: ["default"] } },
    bind() {
      return this;
    },
    async generateText(request: ModelRequest): Promise<ModelTextResult> {
      requests.push(request);
      const fn = steps[Math.min(index, steps.length - 1)]!;
      const result = fn(request, index);
      index += 1;
      return result;
    },
  } as unknown as Model;
  return { model, requests };
}

async function initTempGitWorkspace(prefix: string): Promise<{ dir: string; cleanup: () => Promise<void> }> {
  const raw = await mkdtemp(join(tmpdir(), prefix));
  const dir = await realpath(raw);
  const init = await runHardenedGit(dir, ["init", "-q"], { trust: "read" });
  assert.equal(init.exitCode, 0, init.stderr);
  await writeFile(join(dir, "math.ts"), "export function add(a: number, b: number): number {\n  return a - b;\n}\n", "utf8");
  const add = await runHardenedGit(dir, ["add", "math.ts"], { trust: "read" });
  assert.equal(add.exitCode, 0, add.stderr);
  const commit = await runHardenedGit(
    dir,
    ["-c", "user.name=Test", "-c", "user.email=test@example.com", "commit", "-q", "-m", "initial"],
    { trust: "read" },
  );
  assert.equal(commit.exitCode, 0, commit.stderr);
  return {
    dir,
    cleanup: () => rm(raw, { recursive: true, force: true }),
  };
}

test("config resolution defaults to off, honors explicit boolean over env, and supports ORVLET_ECLOOP=1", () => {
  assert.equal(resolveEvidenceConditionedExecutionConfig(undefined, {}).enabled, false);
  assert.equal(resolveEvidenceConditionedExecutionConfig(undefined, { [ECLOOP_ENV_VAR]: "1" }).enabled, true);
  assert.equal(resolveEvidenceConditionedExecutionConfig(false, { [ECLOOP_ENV_VAR]: "1" }).enabled, false);
  assert.equal(resolveEvidenceConditionedExecutionConfig({ enabled: false }, { [ECLOOP_ENV_VAR]: "1" }).enabled, false);
  assert.equal(resolveEvidenceConditionedExecutionConfig({ enabled: true, maxCheckpointBytes: 1024 }, {}).maxCheckpointBytes, 1024);

  assert.equal(isWorkspaceTestCommand("pnpm test"), true);
  assert.equal(isWorkspaceTestCommand("CI=1 node --test foo.test.ts"), true);
  assert.equal(isWorkspaceTestCommand("cd sub && npx vitest run"), true);
  assert.equal(isWorkspaceTestCommand("cargo test --workspace"), true);
  assert.equal(isWorkspaceTestCommand("echo pnpm test"), false);
  assert.equal(isWorkspaceTestCommand("git status"), false);
  assert.equal(isGitCommitCommand("git commit -m 'fix'"), true);
  assert.equal(isGitCommitCommand("git -C repo commit --amend"), true);
  assert.equal(isGitCommitCommand("git status"), false);
});

test("opt-in off causes zero behavior change: no ledger attached and ApplyPatch runs without prior Read", async (t) => {
  const workspace = await initTempGitWorkspace("orvlet-ecloop-off-");
  t.after(workspace.cleanup);

  const patchText = [
    "*** Begin Patch",
    "*** Update File: math.ts",
    "@@ export function add(a: number, b: number): number {",
    "-  return a - b;",
    "+  return a + b;",
    "*** End Patch",
  ].join("\n");

  const { model } = makeScriptedModel(
    [
      () => ({
        text: "",
        finishReason: "tool_calls",
        usage: { inputTokens: 10, outputTokens: 10 },
        toolCalls: [{ id: "tc-patch-1", name: "ApplyPatch", input: { patch_text: patchText } }],
      }),
      () => ({
        text: "Patched math.ts directly.",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 5 },
      }),
    ],
    { offerApplyPatch: true },
  );

  const runtime = new AgentRuntime(
    "ecloop-off" as SessionId,
    {
      workingDirectory: workspace.dir,
      mode: "yolo",
      modelSelection: { providerId: "fixture", modelId: "ecloop-scripted" },
      modelStreaming: "off",
      toolReflection: { enabled: false },
    },
    {
      eventStore: new InMemorySessionEventStore(),
      permissionBroker: createDenyPermissionBroker({ fullAccessChosen: true }),
      fileSystemPort: new NodeFileSystemAdapter(),
      executionPort: makeScriptedExecutionPort(() => ({ exitCode: 0, stdout: "ok" })),
      modelFactory: () => model,
    },
  );
  t.after(() => runtime.beginShutdown());

  assert.equal(runtime.getEvidenceLedger(), undefined);
  assert.equal(runtime.getLastGreenPatchCheckpoint(), undefined);

  const turn = await runtime.executeTurn("Fix add in math.ts.");
  assert.equal(turn.response, "Patched math.ts directly.");
  const updated = await readFile(join(workspace.dir, "math.ts"), "utf8");
  assert.match(updated, /return a \+ b;/u);
});

test("opt-in on postpones premature edits with structured feedback, then allows once evidence is observed", async (t) => {
  const workspace = await initTempGitWorkspace("orvlet-ecloop-gate-");
  t.after(workspace.cleanup);

  const mathPath = join(workspace.dir, "math.ts");
  const newFilePath = join(workspace.dir, "helper.ts");
  const observedToolMessages: string[] = [];

  const { model } = makeScriptedModel([
    // Step 0: Premature Edit on existing file before Read/Grep.
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [
        {
          id: "tc-premature-edit",
          name: "Edit",
          input: { file_path: mathPath, old_string: "return a - b;", new_string: "return a + b;" },
        },
      ],
    }),
    // Step 1: Observe postponement feedback, inspect with Read + Grep, and create a brand-new file via Write (allowed).
    (request) => {
      observedToolMessages.push(JSON.stringify(request.messages));
      return {
        text: "",
        finishReason: "tool_calls",
        usage: { inputTokens: 10, outputTokens: 10 },
        toolCalls: [
          { id: "tc-read", name: "Read", input: { file_path: mathPath } },
          { id: "tc-grep", name: "Grep", input: { pattern: "add", path: workspace.dir } },
          { id: "tc-write-new", name: "Write", input: { file_path: newFilePath, content: "export const ZERO = 0;\n" } },
        ],
      };
    },
    // Step 2: Retry Edit now that evidence is observed.
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [
        {
          id: "tc-valid-edit",
          name: "Edit",
          input: { file_path: mathPath, old_string: "return a - b;", new_string: "return a + b;" },
        },
      ],
    }),
    // Step 3: Premature git commit before running tests is postponed.
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [{ id: "tc-premature-commit", name: "Bash", input: { command: "git commit -am 'fix'" } }],
    }),
    // Step 4: Finish cleanly without false test-pass claims.
    (request) => {
      observedToolMessages.push(JSON.stringify(request.messages));
      return {
        text: "Updated math.ts and helper.ts; tests still need to be run before committing.",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 8 },
      };
    },
  ]);

  const executedBashCommands: string[] = [];
  const runtime = new AgentRuntime(
    "ecloop-on" as SessionId,
    {
      workingDirectory: workspace.dir,
      mode: "yolo",
      modelSelection: { providerId: "fixture", modelId: "ecloop-scripted" },
      modelStreaming: "off",
      toolReflection: { enabled: false },
      evidenceConditionedExecution: true,
    },
    {
      eventStore: new InMemorySessionEventStore(),
      permissionBroker: createDenyPermissionBroker({ fullAccessChosen: true }),
      fileSystemPort: new NodeFileSystemAdapter(),
      executionPort: makeScriptedExecutionPort((cmd) => {
        executedBashCommands.push(cmd);
        return { exitCode: 0, stdout: "ok" };
      }),
      modelFactory: () => model,
    },
  );
  t.after(() => runtime.beginShutdown());

  await runtime.executeTurn("Fix add in math.ts and create helper.ts.");

  // Premature edit was postponed with structured ECLoop feedback.
  assert.match(observedToolMessages[0]!, /ECLoop postponed Edit/u);
  assert.match(observedToolMessages[0]!, /file_not_read:math\.ts/u);

  // Premature git commit was postponed before reaching ExecutionPort.
  assert.match(observedToolMessages[1]!, /ECLoop postponed Bash commit/u);
  assert.equal(executedBashCommands.length, 0, "postponed git commit must not execute");

  // Retry edit + brand-new file write both succeeded.
  assert.match(await readFile(mathPath, "utf8"), /return a \+ b;/u);
  assert.equal(await readFile(newFilePath, "utf8"), "export const ZERO = 0;\n");

  const ledger = runtime.getEvidenceLedger()!;
  assert.ok(ledger.filesRead.has("math.ts"));
  assert.ok(ledger.symbolsOrCallersSearched.has("add"));
  assert.ok(ledger.mutatedFilesSinceLastGreenTest.has("math.ts"));
  assert.ok(ledger.mutatedFilesSinceLastGreenTest.has("helper.ts"));
});

test("First-Test-Green auto-checkpoint captures exact git diff without polluting history and warns on later regression", async (t) => {
  const workspace = await initTempGitWorkspace("orvlet-ecloop-lag-");
  t.after(workspace.cleanup);

  const mathPath = join(workspace.dir, "math.ts");
  const gitLogBefore = (await runHardenedGit(workspace.dir, ["rev-list", "--count", "HEAD"], { trust: "read" })).stdout.trim();
  const capturedRequests: string[] = [];

  let testRunCount = 0;
  const { model } = makeScriptedModel([
    // Step 0: Read math.ts.
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [{ id: "tc-read", name: "Read", input: { file_path: mathPath } }],
    }),
    // Step 1: Fix add() cleanly.
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [
        {
          id: "tc-edit-good",
          name: "Edit",
          input: { file_path: mathPath, old_string: "return a - b;", new_string: "return a + b;" },
        },
      ],
    }),
    // Step 2: Run workspace test command -> exitCode 0 (First-Test-Green!).
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [{ id: "tc-test-green", name: "Bash", input: { command: "pnpm test" } }],
    }),
    // Step 3: Over-edit breaks math.ts!
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [
        {
          id: "tc-edit-bad",
          name: "Edit",
          input: { file_path: mathPath, old_string: "return a + b;", new_string: "return a * b;" },
        },
      ],
    }),
    // Step 4: Re-run tests -> exitCode 1 (regression after green checkpoint!).
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [{ id: "tc-test-red", name: "Bash", input: { command: "pnpm test" } }],
    }),
    // Step 5: Model receives Termination Lag warning and finishes.
    (request) => {
      capturedRequests.push(JSON.stringify(request.messages.filter((m) => m.role === "tool")));
      return {
        text: "Saw regression warning; stopping to revert to green checkpoint.",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 8 },
      };
    },
  ]);

  const runtime = new AgentRuntime(
    "ecloop-lag" as SessionId,
    {
      workingDirectory: workspace.dir,
      mode: "yolo",
      modelSelection: { providerId: "fixture", modelId: "ecloop-scripted" },
      modelStreaming: "off",
      toolReflection: { enabled: false },
      evidenceConditionedExecution: true,
    },
    {
      eventStore: new InMemorySessionEventStore(),
      permissionBroker: createDenyPermissionBroker({ fullAccessChosen: true }),
      fileSystemPort: new NodeFileSystemAdapter(),
      executionPort: makeScriptedExecutionPort(() => {
        testRunCount += 1;
        return testRunCount === 1
          ? { exitCode: 0, stdout: "PASS math.test.ts" }
          : { exitCode: 1, stderr: "FAIL math.test.ts: expected 5 got 6" };
      }),
      modelFactory: () => model,
    },
  );
  t.after(() => runtime.beginShutdown());

  await runtime.executeTurn("Fix add in math.ts and verify tests.");

  const firstGreen = runtime.getFirstGreenPatchCheckpoint();
  const lastGreen = runtime.getLastGreenPatchCheckpoint();
  assert.ok(firstGreen, "First-Test-Green checkpoint must be recorded");
  assert.deepEqual(lastGreen, firstGreen, "Regressing test must preserve the last green checkpoint");
  assert.equal(firstGreen.isGitRepo, true);
  assert.equal(firstGreen.truncated, false);
  assert.equal(firstGreen.command, "pnpm test");
  assert.equal(firstGreen.step, 3);
  assert.match(firstGreen.hash, /^[a-f0-9]{64}$/u);
  assert.match(firstGreen.diff, /-  return a - b;/u);
  assert.match(firstGreen.diff, /\+  return a \+ b;/u);
  assert.doesNotMatch(firstGreen.diff, /return a \* b;/u, "Green checkpoint must contain the green diff, not the later broken edit");
  assert.deepEqual(firstGreen.mutatedFiles, ["math.ts"]);

  // Git history was never polluted (no commits, tags, or stashes created).
  const gitLogAfter = (await runHardenedGit(workspace.dir, ["rev-list", "--count", "HEAD"], { trust: "read" })).stdout.trim();
  const stashList = (await runHardenedGit(workspace.dir, ["stash", "list"], { trust: "read" })).stdout.trim();
  assert.equal(gitLogAfter, gitLogBefore);
  assert.equal(stashList, "");

  // Regression warning surfaced to model AND recorded in ledger.
  assert.match(capturedRequests[0]!, /ECLoop Termination Lag/u);
  assert.match(capturedRequests[0]!, /Tests previously passed at step 3/u);
  assert.match(capturedRequests[0]!, /consider reverting to the green checkpoint instead of over-editing/iu);
  const warnings = runtime.getEvidenceLedger()!.getTerminationLagWarnings();
  assert.equal(warnings.length, 1);
  assert.equal(warnings[0]?.code, "ECLOOP_TERMINATION_LAG_REGRESSION");
  assert.equal(warnings[0]?.checkpointStep, 3);
  assert.equal(warnings[0]?.failingExitCode, 1);
});

test("byte cap strictly bounds oversized diffs and non-git workspaces stay safe without throwing", async (t) => {
  // 1) Non-git workspace safety.
  const rawNonGit = await mkdtemp(join(tmpdir(), "orvlet-ecloop-nongit-"));
  const nonGitDir = await realpath(rawNonGit);
  t.after(() => rm(rawNonGit, { recursive: true, force: true }));
  await writeFile(join(nonGitDir, "notes.txt"), "hello\n", "utf8");

  const nonGitDiff = await captureWorkspaceGitDiff(nonGitDir, 1024);
  assert.equal(nonGitDiff.isGitRepo, false);
  assert.equal(nonGitDiff.diff, "");
  assert.equal(nonGitDiff.byteLength, 0);
  assert.equal(nonGitDiff.truncated, false);

  const nonGitLedger = new EvidenceConditionLedger({ workspaceRoot: nonGitDir, maxCheckpointBytes: 128 });
  await nonGitLedger.observeToolResult({
    toolName: "Edit",
    input: { file_path: "notes.txt" },
    result: { toolCallId: "1", toolName: "Edit", success: true, startedAt: new Date(), completedAt: new Date(), durationMs: 1 },
    workingDirectory: nonGitDir,
    workspaceRoot: nonGitDir,
  });
  const obs = await nonGitLedger.observeToolResult({
    toolName: "Bash",
    input: { command: "node --test" },
    result: {
      toolCallId: "2",
      toolName: "Bash",
      success: true,
      output: { exitCode: 0, stdout: "ok", stderr: "" },
      startedAt: new Date(),
      completedAt: new Date(),
      durationMs: 1,
    },
    workingDirectory: nonGitDir,
    workspaceRoot: nonGitDir,
  });
  assert.ok(obs.greenCheckpoint);
  assert.equal(obs.greenCheckpoint.isGitRepo, false);
  assert.equal(obs.greenCheckpoint.diff, "");
  assert.equal(obs.greenCheckpoint.byteLength, 0);

  // 2) Strict UTF-8 byte cap (including multibyte characters).
  const multiByte = "αβγδεζηθικλμνξοπ".repeat(40);
  const capped = boundUtf8Text(multiByte, 65);
  assert.equal(capped.truncated, true);
  assert.ok(capped.byteLength <= 65);
  assert.equal(Buffer.byteLength(capped.text, "utf8"), capped.byteLength);
  assert.ok(!capped.text.includes("\uFFFD"), "UTF-8 truncation must not split multibyte codepoints");

  // 3) Real git repo with oversized diff capped by maxCheckpointBytes.
  const gitWs = await initTempGitWorkspace("orvlet-ecloop-cap-");
  t.after(gitWs.cleanup);
  await writeFile(join(gitWs.dir, "math.ts"), `${"// large diff line\n".repeat(400)}`, "utf8");
  const cappedGit = await captureWorkspaceGitDiff(gitWs.dir, 256);
  assert.equal(cappedGit.isGitRepo, true);
  assert.equal(cappedGit.truncated, true);
  assert.ok(cappedGit.byteLength <= 256);
  assert.equal(Buffer.byteLength(cappedGit.diff, "utf8"), cappedGit.byteLength);

  // 4) Turn-budget warning when green checkpoint exists and later edits are unverified.
  const budgetLedger = new EvidenceConditionLedger({
    workspaceRoot: gitWs.dir,
    maxCheckpointBytes: 256,
    captureDiff: async () => cappedGit,
  });
  await budgetLedger.observeToolResult({
    toolName: "Edit",
    input: { file_path: "math.ts" },
    result: { toolCallId: "e1", toolName: "Edit", success: true, startedAt: new Date(), completedAt: new Date(), durationMs: 1 },
    workingDirectory: gitWs.dir,
    workspaceRoot: gitWs.dir,
  });
  await budgetLedger.observeToolResult({
    toolName: "Bash",
    input: { command: "vitest run" },
    result: {
      toolCallId: "b1",
      toolName: "Bash",
      success: true,
      output: { exitCode: 0, stdout: "ok", stderr: "" },
      startedAt: new Date(),
      completedAt: new Date(),
      durationMs: 1,
    },
    workingDirectory: gitWs.dir,
    workspaceRoot: gitWs.dir,
  });
  await budgetLedger.observeToolResult({
    toolName: "Edit",
    input: { file_path: "math.ts" },
    result: { toolCallId: "e2", toolName: "Edit", success: true, startedAt: new Date(), completedAt: new Date(), durationMs: 1 },
    workingDirectory: gitWs.dir,
    workspaceRoot: gitWs.dir,
  });
  const budgetWarning = budgetLedger.evaluateTurnBudgetWarning();
  assert.ok(budgetWarning);
  assert.equal(budgetWarning.code, "ECLOOP_TERMINATION_LAG_BUDGET");
  assert.match(budgetWarning.message, /Tests previously passed at step 2/u);
});

test("bounded completion-claim check reminds once when unverified edits claim tests pass, then terminates cleanly", async (t) => {
  const workspace = await initTempGitWorkspace("orvlet-ecloop-claim-");
  t.after(workspace.cleanup);
  const mathPath = join(workspace.dir, "math.ts");
  const seenRequests: string[] = [];

  const { model } = makeScriptedModel([
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [{ id: "tc-read", name: "Read", input: { file_path: mathPath } }],
    }),
    () => ({
      text: "",
      finishReason: "tool_calls",
      usage: { inputTokens: 10, outputTokens: 10 },
      toolCalls: [
        {
          id: "tc-edit",
          name: "Edit",
          input: { file_path: mathPath, old_string: "return a - b;", new_string: "return a + b;" },
        },
      ],
    }),
    // Prematurely claims tests pass without having executed tests.
    () => ({
      text: "All tests pass and the change is ready to commit.",
      finishReason: "stop",
      usage: { inputTokens: 10, outputTokens: 10 },
    }),
    // Follow-up receives bounded reminder once and terminates cleanly even if still without test run.
    (request) => {
      seenRequests.push(JSON.stringify(request.messages));
      return {
        text: "Understood — I have not run the test suite yet; please run tests before committing.",
        finishReason: "stop",
        usage: { inputTokens: 10, outputTokens: 10 },
      };
    },
  ]);

  const previousEnv = process.env[ECLOOP_ENV_VAR];
  process.env[ECLOOP_ENV_VAR] = "1";
  t.after(() => {
    if (previousEnv === undefined) delete process.env[ECLOOP_ENV_VAR];
    else process.env[ECLOOP_ENV_VAR] = previousEnv;
  });

  const runtime = new AgentRuntime(
    "ecloop-env" as SessionId,
    {
      workingDirectory: workspace.dir,
      mode: "yolo",
      modelSelection: { providerId: "fixture", modelId: "ecloop-scripted" },
      modelStreaming: "off",
      toolReflection: { enabled: false },
    },
    {
      eventStore: new InMemorySessionEventStore(),
      permissionBroker: createDenyPermissionBroker({ fullAccessChosen: true }),
      fileSystemPort: new NodeFileSystemAdapter(),
      executionPort: makeScriptedExecutionPort(() => ({ exitCode: 0, stdout: "ok" })),
      modelFactory: () => model,
    },
  );
  t.after(() => runtime.beginShutdown());

  assert.ok(runtime.getEvidenceLedger(), "ORVLET_ECLOOP=1 must attach ledger");
  const turn = await runtime.executeTurn("Fix add in math.ts.");
  assert.equal(seenRequests.length, 1);
  assert.match(seenRequests[0]!, /ECLoop completion check/u);
  assert.match(seenRequests[0]!, /math\.ts/u);
  assert.match(turn.response, /have not run the test suite yet/u);
});
