// specs/recipes.md: recipe parsing and validation, values and rendering, files, and the
// success-check retry loop (with fake task and check ports).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { Emitter } from "@orvlet/rpc";
import {
  buildSuccessCheckFollowUp,
  renderRecipePrompt,
  resolveRecipeValues,
  slugifyRecipeName,
  validateRecipeDefinition,
  type RecipeDefinition,
  type RecipeRunSnapshot,
} from "@orvlet/shared";
import { listRecipeFiles, parseRecipeText, writeRecipeFile } from "../src/recipes/recipeFiles.js";
import { RecipeRunManager, type RecipeTaskPort } from "../src/recipes/recipeRunManager.js";
import { resolveCheckSandbox, type CheckSandboxResolution, type SuccessCheckResult } from "../src/recipes/successCheckRunner.js";
import type { OrvletTaskTerminalOutcome } from "../src/session/orvletTaskService.js";
import type { OrvletStreamEvent } from "@orvlet/shared";

const VALID = `
version: 1
title: Add unit tests
instructions: Follow CONTRIBUTING.md.
prompt: |
  Write tests for {{ module }} covering {{focus}}.
parameters:
  - key: module
    type: string
    required: true
  - key: focus
    type: select
    options: [edge cases, error handling]
    default: edge cases
settings:
  model: ollama/qwen3:8b
  mode: plan
successCheck:
  command: pnpm test
  maxRetries: 2
`;

async function tempDir(t: test.TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-recipes-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test("a valid recipe parses", () => {
  const parsed = parseRecipeText(VALID);
  assert.ok(parsed.ok, JSON.stringify(parsed));
  assert.equal(parsed.recipe.title, "Add unit tests");
  assert.equal(parsed.recipe.successCheck?.maxRetries, 2);
});

test("syntax errors, unknown keys and bad fields are reported with their path", () => {
  const syntax = parseRecipeText("version: 1\ntitle: [unclosed");
  assert.ok(!syntax.ok && syntax.issues[0]!.startsWith("YAML syntax error"));

  const unknown = validateRecipeDefinition({ version: 1, title: "T", prompt: "P", colour: "red" });
  assert.ok(!unknown.ok);
  assert.match(unknown.issues.join("\n"), /unknown key colour/);

  const badVersion = validateRecipeDefinition({ version: 2, title: "T", prompt: "P" });
  assert.ok(!badVersion.ok && badVersion.issues.some((issue) => issue.startsWith("version:")));

  const retries = validateRecipeDefinition({
    version: 1,
    title: "T",
    prompt: "P",
    successCheck: { command: "true", maxRetries: 4 },
  });
  assert.ok(!retries.ok && retries.issues.some((issue) => issue.startsWith("successCheck.maxRetries")));

  const badModel = validateRecipeDefinition({ version: 1, title: "T", prompt: "P", settings: { model: "qwen" } });
  assert.ok(!badModel.ok && badModel.issues.some((issue) => issue.startsWith("settings.model")));

  const yolo = validateRecipeDefinition({ version: 1, title: "T", prompt: "P", settings: { mode: "yolo" } });
  assert.ok(!yolo.ok && yolo.issues.some((issue) => issue.startsWith("settings.mode")));
});

test("placeholders must be declared and never appear in the check command", () => {
  const undeclared = validateRecipeDefinition({ version: 1, title: "T", prompt: "Fix {{target}}" });
  assert.ok(!undeclared.ok);
  assert.match(undeclared.issues[0]!, /uses \{\{target\}\} but no parameter named "target"/);

  const inCommand = validateRecipeDefinition({
    version: 1,
    title: "T",
    prompt: "Fix {{target}}",
    parameters: [{ key: "target", type: "string" }],
    successCheck: { command: "pnpm test {{target}}" },
  });
  assert.ok(!inCommand.ok && inCommand.issues.some((issue) => issue.startsWith("successCheck.command")));
});

test("parameter definitions are checked by type", () => {
  const result = validateRecipeDefinition({
    version: 1,
    title: "T",
    prompt: "{{a}} {{b}} {{c}}",
    parameters: [
      { key: "a", type: "select" },
      { key: "b", type: "number", default: "many" },
      { key: "c", type: "string", options: ["x"] },
      { key: "a", type: "string" },
    ],
  });
  assert.ok(!result.ok);
  const text = result.issues.join("\n");
  assert.match(text, /parameters\[0\]\.options: a select parameter needs options/);
  assert.match(text, /parameters\[1\]\.default: must be a number/);
  assert.match(text, /parameters\[2\]\.options: only select parameters have options/);
  assert.match(text, /parameters\[3\]\.key: "a" is declared twice/);
});

test("values are validated and the prompt is rendered in one pass", () => {
  const parsed = parseRecipeText(VALID);
  assert.ok(parsed.ok);
  const missing = renderRecipePrompt(parsed.recipe, {});
  assert.ok(!missing.ok);
  assert.deepEqual(missing.issues, ["module: a value is required"]);

  const badSelect = resolveRecipeValues(parsed.recipe, { module: "a.ts", focus: "speed" });
  assert.ok(!badSelect.ok && badSelect.issues[0] === "focus: must be one of the options");

  const multiLine = resolveRecipeValues(parsed.recipe, { module: "a\nb" });
  assert.ok(!multiLine.ok && multiLine.issues[0] === "module: must be a single line");

  const rendered = renderRecipePrompt(parsed.recipe, { module: "src/{{focus}}.ts" });
  assert.ok(rendered.ok);
  assert.equal(
    rendered.text,
    "Follow CONTRIBUTING.md.\n\nWrite tests for src/{{focus}}.ts covering edge cases.",
  );
  const unknown = renderRecipePrompt(parsed.recipe, { module: "x", other: "y" });
  assert.ok(!unknown.ok && unknown.issues[0] === "other: this recipe has no such parameter");
});

test("number and boolean values are normalized", () => {
  const recipe = validateRecipeDefinition({
    version: 1,
    title: "T",
    prompt: "n={{n}} b={{b}}",
    parameters: [
      { key: "n", type: "number", required: true },
      { key: "b", type: "boolean", default: false },
    ],
  });
  assert.ok(recipe.ok);
  const rendered = renderRecipePrompt(recipe.recipe, { n: " 3.50 ", b: "true" });
  assert.ok(rendered.ok && rendered.text === "n=3.5 b=true");
  assert.ok(!renderRecipePrompt(recipe.recipe, { n: "x" }).ok);
});

test("slugs and follow-up messages", () => {
  assert.equal(slugifyRecipeName("  Fix the Build!  "), "fix-the-build");
  assert.equal(slugifyRecipeName("!!!"), "recipe");
  const message = buildSuccessCheckFollowUp({
    command: "pnpm test",
    exitCode: 1,
    timedOut: false,
    output: `${"x".repeat(5_000)}END`,
    retry: 1,
    maxRetries: 2,
  });
  assert.match(message, /^The success check failed \(retry 1 of 2\)\./);
  assert.match(message, /Exit code: 1/);
  assert.ok(message.includes("END"));
  assert.ok(message.length < 4_400);
});

test("recipe files: listing, name rules, invalid files and overwrite refusal", async (t) => {
  const root = await tempDir(t);
  const home = await tempDir(t);
  const folder = join(root, ".orvlet", "recipes");
  await mkdir(folder, { recursive: true });
  await writeFile(join(folder, "good.yaml"), VALID);
  await writeFile(join(folder, "Bad Name.yaml"), VALID);
  await writeFile(join(folder, "broken.yml"), "version: 1\ntitle: x\n");
  await writeFile(join(folder, "notes.txt"), "ignored");
  const listing = await listRecipeFiles(root, home);
  assert.deepEqual(listing.errors, []);
  const byName = new Map(listing.recipes.map((recipe) => [recipe.name, recipe]));
  assert.equal(listing.recipes.length, 3);
  assert.ok(byName.get("good")?.recipe);
  assert.equal(byName.get("good")?.id, "project:good");
  assert.match(byName.get("good")?.contentHash ?? "", /^[0-9a-f]{64}$/);
  assert.match(byName.get("Bad Name")?.issues?.[0] ?? "", /file name/);
  assert.match(byName.get("broken")?.issues?.join("\n") ?? "", /prompt/);

  const parsed = parseRecipeText(VALID);
  assert.ok(parsed.ok);
  const saved = await writeRecipeFile({ scope: "user", name: "mine", recipe: parsed.recipe, projectRoot: root, home });
  assert.equal(saved.id, "user:mine");
  assert.ok(saved.recipe);
  await assert.rejects(
    writeRecipeFile({ scope: "user", name: "mine", recipe: parsed.recipe, projectRoot: root, home }),
    /already exists/,
  );
  await writeRecipeFile({ scope: "user", name: "mine", recipe: parsed.recipe, projectRoot: root, home, overwrite: true });
  await assert.rejects(
    writeRecipeFile({ scope: "user", name: "../x", recipe: parsed.recipe, projectRoot: root, home }),
    /file name/,
  );
});

// ── Success-check loop ───────────────────────────────────────────────────────────────

function fakeTasks() {
  const emitters = new Map<string, Emitter<OrvletTaskTerminalOutcome>>();
  const turnEvents = new Emitter<OrvletStreamEvent>();
  const sent: Array<{ traceId: string; content: string }> = [];
  const port: RecipeTaskPort = {
    async createTask() {
      return { taskId: "task-1" } as Awaited<ReturnType<RecipeTaskPort["createTask"]>>;
    },
    async sendPrompt(params) {
      sent.push({ traceId: params.traceId, content: params.content });
    },
    async deleteTask() {
      throw new Error("unexpected deleteTask: a sent task is never removed");
    },
    onDynamicTaskEvent() {
      return turnEvents.event;
    },
    onDynamicTaskTerminalOutcome(taskId) {
      let emitter = emitters.get(taskId);
      if (!emitter) {
        emitter = new Emitter<OrvletTaskTerminalOutcome>();
        emitters.set(taskId, emitter);
      }
      return emitter.event;
    },
  };
  const finishTurn = (outcome: Partial<OrvletTaskTerminalOutcome> = {}) =>
    emitters.get("task-1")?.fire({
      taskId: "task-1",
      inputId: sent.at(-1)?.traceId,
      outcome: "succeeded",
      ...outcome,
    });
  const startTurn = (inputId: string) =>
    turnEvents.fire({ type: "task_run_started", taskId: "task-1", traceId: inputId, inputId, startedAt: 1 } as OrvletStreamEvent);
  return { port, sent, finishTurn, startTurn };
}

const project = { workspaceKey: "/p", workspacePath: "/p", root: "/p" };
const sandboxOk: CheckSandboxResolution = {
  ok: true,
  sandbox: { enforcement: "seatbelt", mode: "workspace-write", network: "off", label: "Workspace write · network off" },
};

function recipeWithCheck(maxRetries: number): RecipeDefinition {
  const parsed = validateRecipeDefinition({
    version: 1,
    title: "Check",
    prompt: "Do it",
    successCheck: { command: "make check", maxRetries },
  });
  assert.ok(parsed.ok);
  return parsed.recipe;
}

async function settle(manager: RecipeRunManager, runId: string, predicate: (run: RecipeRunSnapshot) => boolean) {
  for (let i = 0; i < 200; i += 1) {
    const run = manager.get(runId);
    if (run && predicate(run)) return run;
    await new Promise((resolve) => setTimeout(resolve, 1));
  }
  throw new Error(`run did not settle: ${JSON.stringify(manager.get(runId))}`);
}

function checkSequence(results: SuccessCheckResult[]) {
  const calls: string[] = [];
  return {
    calls,
    run: async (request: { command: string }) => {
      calls.push(request.command);
      const next = results.shift();
      if (!next) throw new Error("unexpected check");
      return next;
    },
  };
}

test("a check that fails once then passes sends one follow-up and passes", async () => {
  const tasks = fakeTasks();
  const checks = checkSequence([
    { exitCode: 1, timedOut: false, output: "1 failing test" },
    { exitCode: 0, timedOut: false, output: "ok" },
  ]);
  const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checks.run, resolveSandbox: async () => sandboxOk });
  const run = await manager.start({ project, recipeId: "project:check", recipe: recipeWithCheck(2), prompt: "Do it" });
  assert.equal(tasks.sent[0]!.traceId, `recipe:${run.runId}:0`);
  tasks.finishTurn();
  await settle(manager, run.runId, (r) => r.status === "retrying" && tasks.sent.length === 2);
  assert.match(tasks.sent[1]!.content, /retry 1 of 2[\s\S]*1 failing test/);
  assert.equal(tasks.sent[1]!.traceId, `recipe:${run.runId}:1`);
  tasks.finishTurn();
  const done = await settle(manager, run.runId, (r) => r.status === "passed");
  assert.equal(done.retriesUsed, 1);
  assert.equal(done.check?.sandbox, "Workspace write · network off");
  assert.deepEqual(checks.calls, ["make check", "make check"]);
});

test("retries stop at the cap", async () => {
  const tasks = fakeTasks();
  const failing = { exitCode: 2, timedOut: false, output: "still broken" };
  const checks = checkSequence([failing, failing, failing]);
  const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checks.run, resolveSandbox: async () => sandboxOk });
  const run = await manager.start({ project, recipeId: "project:check", recipe: recipeWithCheck(2), prompt: "Do it" });
  for (let turn = 0; turn < 3; turn += 1) {
    tasks.finishTurn();
    await settle(manager, run.runId, (r) => r.status !== "running" && r.status !== "checking");
  }
  const done = await settle(manager, run.runId, (r) => r.status === "check-failed");
  assert.equal(done.retriesUsed, 2);
  assert.equal(tasks.sent.length, 3, "first prompt plus two follow-ups");
  assert.equal(checks.calls.length, 3);
  assert.equal(done.check?.lastExitCode, 2);
});

test("no retries by default; agent failure, stop and interruption end the loop without a check", async () => {
  {
    const tasks = fakeTasks();
    const checks = checkSequence([{ exitCode: 1, timedOut: false, output: "" }]);
    const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checks.run, resolveSandbox: async () => sandboxOk });
    const run = await manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(0), prompt: "p" });
    tasks.finishTurn();
    await settle(manager, run.runId, (r) => r.status === "check-failed");
    assert.equal(tasks.sent.length, 1);
  }
  for (const [outcome, status] of [
    [{ outcome: "failed", error: "model error" }, "agent-failed"],
    [{ interrupted: true }, "stopped"],
  ] as const) {
    const tasks = fakeTasks();
    const checks = checkSequence([]);
    const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checks.run, resolveSandbox: async () => sandboxOk });
    const run = await manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(3), prompt: "p" });
    tasks.finishTurn(outcome);
    await settle(manager, run.runId, (r) => r.status === status);
    assert.equal(checks.calls.length, 0);
  }
  const tasks = fakeTasks();
  const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checkSequence([]).run, resolveSandbox: async () => sandboxOk });
  const run = await manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(1), prompt: "p" });
  assert.equal(manager.stop(run.runId)?.status, "stopped");
  tasks.finishTurn();
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(manager.get(run.runId)?.status, "stopped");
});

test("a turn the run did not start is ignored, and a recipe without a check completes", async () => {
  const tasks = fakeTasks();
  const checks = checkSequence([{ exitCode: 0, timedOut: false, output: "" }]);
  const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checks.run, resolveSandbox: async () => sandboxOk });
  const run = await manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(1), prompt: "p" });
  tasks.finishTurn({ inputId: "user-typed-something" });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(manager.get(run.runId)?.status, "running");
  tasks.finishTurn();
  await settle(manager, run.runId, (r) => r.status === "passed");

  const plain = validateRecipeDefinition({ version: 1, title: "Plain", prompt: "p" });
  assert.ok(plain.ok);
  const tasks2 = fakeTasks();
  const manager2 = new RecipeRunManager({ tasks: tasks2.port, runCheck: checkSequence([]).run, resolveSandbox: async () => sandboxOk });
  const run2 = await manager2.start({ project, recipeId: "p:y", recipe: plain.recipe, prompt: "p" });
  tasks2.finishTurn();
  await settle(manager2, run2.runId, (r) => r.status === "completed");
});

test("an unavailable sandbox never runs the check", async () => {
  const tasks = fakeTasks();
  const checks = checkSequence([]);
  const manager = new RecipeRunManager({
    tasks: tasks.port,
    runCheck: checks.run,
    resolveSandbox: async () => ({ ok: false, reason: "The command sandbox is not available on this system, so the check was not run." }),
  });
  const run = await manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(3), prompt: "p" });
  tasks.finishTurn();
  const done = await settle(manager, run.runId, (r) => r.status === "check-unavailable");
  assert.match(done.error ?? "", /not available/);
  assert.equal(checks.calls.length, 0);
});

test("check sandbox choice: project mode when sandboxed, else workspace write without network", async () => {
  const base = { filePath: "/f", settings: { version: 1 as const }, platform: "darwin", enforcement: "seatbelt" as const };
  const full = await resolveCheckSandbox({
    ...base,
    effective: { policy: { mode: "full-access", network: "on", autoApprove: false }, source: "builtin" },
  });
  assert.ok(full.ok && full.sandbox.mode === "workspace-write" && full.sandbox.network === "off");
  const readOnly = await resolveCheckSandbox({
    ...base,
    effective: { policy: { mode: "read-only", network: "on", autoApprove: false }, source: "project" },
  });
  assert.ok(readOnly.ok && readOnly.sandbox.mode === "read-only" && readOnly.sandbox.network === "on");
  assert.equal(readOnly.ok && readOnly.sandbox.label, "Read only · network on");
  const none = await resolveCheckSandbox({ ...base, enforcement: "none", effective: full.ok ? { policy: { mode: "full-access", network: "on", autoApprove: false }, source: "builtin" } : (undefined as never) });
  assert.ok(!none.ok);
  const invalid = await resolveCheckSandbox({ ...base, error: "bad json", effective: { policy: { mode: "full-access", network: "on", autoApprove: false }, source: "builtin" } });
  assert.ok(!invalid.ok && /invalid/.test(invalid.reason));
});

test("runSuccessCheck runs inside the macOS sandbox", { skip: process.platform !== "darwin" }, async (t) => {
  const { runSuccessCheck } = await import("../src/recipes/successCheckRunner.js");
  const root = await tempDir(t);
  // Temporary folders stay writable in the sandbox, so the escape target is in the home folder, or
  // in /Users/Shared when the tests run with a temporary home folder.
  const os = await import("node:os");
  const home = await realpath(os.homedir());
  const temporaryHome = home.startsWith("/private/tmp/") || home.startsWith(`${await realpath(os.tmpdir())}/`);
  const outside = join(temporaryHome ? "/Users/Shared" : home, `.orvlet-recipe-check-${process.pid}`);
  t.after(() => rm(outside, { recursive: true, force: true }));
  const sandbox = { enforcement: "seatbelt" as const, mode: "workspace-write" as const, network: "off" as const, label: "" };
  const inside = await runSuccessCheck({
    command: "echo ok > inside.txt && cat inside.txt && echo $ORVLET_RECIPE_CHECK && exit 3",
    cwd: root,
    timeoutMs: 20_000,
    sandbox,
  });
  assert.equal(inside.exitCode, 3);
  assert.match(inside.output, /ok\n1\n/);
  const denied = await runSuccessCheck({
    command: `echo x > ${JSON.stringify(outside)}`,
    cwd: root,
    timeoutMs: 20_000,
    sandbox,
  });
  assert.notEqual(denied.exitCode, 0);
  assert.match(denied.output, /operation not permitted/i);
  const slow = await runSuccessCheck({ command: "sleep 30", cwd: root, timeoutMs: 300, sandbox });
  assert.equal(slow.timedOut, true);
  assert.equal(slow.exitCode, null);
});

test("a check whose run was already stopped ends at once", { skip: process.platform !== "darwin" }, async (t) => {
  const { runSuccessCheck } = await import("../src/recipes/successCheckRunner.js");
  const root = await tempDir(t);
  const sandbox = { enforcement: "seatbelt" as const, mode: "workspace-write" as const, network: "off" as const, label: "" };
  const controller = new AbortController();
  controller.abort();
  const started = Date.now();
  await assert.rejects(runSuccessCheck({
    command: "sleep 3; echo done > marker.txt",
    cwd: root,
    timeoutMs: 20_000,
    sandbox,
    signal: controller.signal,
  }), { name: "AbortError" });
  assert.ok(Date.now() - started < 2_500, `took ${Date.now() - started} ms`);
  assert.equal(await stat(join(root, "marker.txt")).catch(() => null), null);
});

test("a running check does not outlive a Host that is killed (specs/process-lifecycle.md)", { skip: process.platform !== "darwin" }, async (t) => {
  const { spawn } = await import("node:child_process");
  const { readFile } = await import("node:fs/promises");
  const root = await tempDir(t);
  const pidFile = join(root, "check.pid");
  const runnerModule = new URL("../src/recipes/successCheckRunner.ts", import.meta.url).pathname;
  const hostFile = join(root, "host.mts");
  await writeFile(
    hostFile,
    `import { runSuccessCheck } from ${JSON.stringify(runnerModule)};
void runSuccessCheck({
  command: "echo $$ > check.pid; exec sleep 60",
  cwd: ${JSON.stringify(root)},
  timeoutMs: 120_000,
  sandbox: { enforcement: "seatbelt", mode: "workspace-write", network: "off", label: "" },
});
setInterval(() => {}, 1000);
`,
  );
  const host = spawn(process.execPath, ["--import", "tsx", hostFile], { stdio: "ignore" });
  t.after(() => host.kill("SIGKILL"));
  const alive = (pid: number) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let pid = 0;
  for (let i = 0; i < 150 && !pid; i++) {
    pid = Number((await readFile(pidFile, "utf8").catch(() => "")).trim()) || 0;
    if (!pid) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(pid > 0, "the check started");
  t.after(() => {
    if (alive(pid)) process.kill(pid, "SIGKILL");
  });
  assert.equal(alive(pid), true);
  host.kill("SIGKILL");
  let gone = false;
  for (let i = 0; i < 80 && !gone; i++) {
    gone = !alive(pid);
    if (!gone) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.equal(gone, true, "the check's process group ends when its Host dies");
});

// ── First message fails (specs/recipes.md, "Failure semantics") ───────────────────────

function failingTasks(failOn: number) {
  const base = fakeTasks();
  const deleted: Array<{ taskId: string; workspacePath: string; workspaceIdentity?: string }> = [];
  let sends = 0;
  const port: RecipeTaskPort = {
    ...base.port,
    async sendPrompt(params) {
      sends += 1;
      if (sends === failOn) throw new Error("agent unavailable");
      await base.port.sendPrompt(params);
    },
    async deleteTask(params) {
      deleted.push(params);
    },
  };
  return { ...base, port, deleted };
}

test("a first message that cannot be sent removes the empty task and reports it", async () => {
  const tasks = failingTasks(1);
  const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checkSequence([]).run, resolveSandbox: async () => sandboxOk });
  await assert.rejects(
    manager.start({ project: { ...project, workspaceIdentity: "remote:ssh:host:/p" }, recipeId: "p:x", recipe: recipeWithCheck(1), prompt: "p" }),
    /could not be sent: agent unavailable\. The empty task was removed; press Start to try again\./,
  );
  assert.deepEqual(tasks.deleted, [{ taskId: "task-1", workspacePath: "/p", workspaceIdentity: "remote:ssh:host:/p" }]);
  const [run] = manager.list();
  assert.equal(run?.status, "agent-failed");
  assert.match(run?.error ?? "", /empty task was removed/);
});

test("a failed follow-up never removes the task, and a sent first message keeps it", async () => {
  const tasks = failingTasks(2);
  const checks = checkSequence([{ exitCode: 1, timedOut: false, output: "failing" }]);
  const manager = new RecipeRunManager({ tasks: tasks.port, runCheck: checks.run, resolveSandbox: async () => sandboxOk });
  const run = await manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(2), prompt: "p" });
  tasks.finishTurn();
  const done = await settle(manager, run.runId, (r) => r.status === "agent-failed");
  assert.match(done.error ?? "", /could not be sent/);
  assert.doesNotMatch(done.error ?? "", /removed/);
  assert.deepEqual(tasks.deleted, []);
});

test("a task whose removal fails still reports the send error", async () => {
  const tasks = failingTasks(1);
  const warnings: string[] = [];
  const manager = new RecipeRunManager({
    tasks: { ...tasks.port, deleteTask: async () => { throw new Error("index locked"); } },
    runCheck: checkSequence([]).run,
    resolveSandbox: async () => sandboxOk,
    logger: { warn: (message) => warnings.push(message) },
  });
  await assert.rejects(manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(1), prompt: "p" }), /could not be sent: agent unavailable$/);
  assert.equal(warnings.length, 1);
});

test("a user's own turn that ends after a follow-up was sent is not taken for the follow-up", async () => {
  const tasks = fakeTasks();
  let releaseFirstCheck: () => void = () => undefined;
  const firstCheckGate = new Promise<void>((resolve) => (releaseFirstCheck = resolve));
  const results: SuccessCheckResult[] = [
    { exitCode: 1, timedOut: false, output: "broken" },
    { exitCode: 0, timedOut: false, output: "ok" },
  ];
  let checkCount = 0;
  const manager = new RecipeRunManager({
    tasks: tasks.port,
    runCheck: async () => {
      checkCount += 1;
      if (checkCount === 1) await firstCheckGate;
      return results.shift()!;
    },
    resolveSandbox: async () => sandboxOk,
  });
  const run = await manager.start({ project, recipeId: "p:x", recipe: recipeWithCheck(1), prompt: "p" });
  tasks.startTurn(`recipe:${run.runId}:0`);
  tasks.finishTurn({ inputId: undefined });
  await settle(manager, run.runId, (r) => r.status === "checking");
  // The user sends their own message while the check runs; its turn starts.
  tasks.startTurn("user-message-1");
  releaseFirstCheck();
  await settle(manager, run.runId, (r) => r.status === "retrying" && tasks.sent.length === 2);
  // The user's turn ends; the Host attributes it to the last message sent (the follow-up).
  tasks.finishTurn({ inputId: `recipe:${run.runId}:1` });
  await new Promise((resolve) => setTimeout(resolve, 5));
  assert.equal(manager.get(run.runId)?.status, "retrying");
  assert.equal(checkCount, 1, "the check did not run for the user's turn");
  // The follow-up's own turn starts and ends: the check runs again.
  tasks.startTurn(`recipe:${run.runId}:1`);
  tasks.finishTurn({ inputId: undefined });
  await settle(manager, run.runId, (r) => r.status === "passed");
  assert.equal(checkCount, 2);
});
