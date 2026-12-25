// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/bash-sanitized-output.row3241.test.ts
// Row 3241, P1-B: Bash writes its merged stdout/stderr to a file. With resolved secrets in the
// approved command, the adapter must mask at the existing output writer, before any bytes reach
// the file or a reader. Real NodeExecutionAdapter, real child processes and disposable files;
// masking uses the production streaming masker and no secret resolver is installed.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest } from "@orvlet/contracts";
import type { RuntimeTaskSnapshot } from "../../core/src/runtime-task/registry.ts";
import {
  createPastedSecretStreamMasker,
  pastedSecretPlaceholder,
} from "@orvlet/shared/pasted-secrets";
import { NodeExecutionAdapter } from "../src/exec/node-execution-adapter.ts";
import { projectTask } from "../../core/src/tool/handlers/task-output-projection.ts";
import type { ToolExecutionContext } from "../../core/src/tool/types.ts";

const ID_A = "0123456789abcdef";
const ID_B = "fedcba9876543210";
const VALUE_A = "fixture-3241-background-value-alpha-☃";
const VALUE_B = "fixture-3241-background-value-beta";
const PLACEHOLDER_A = pastedSecretPlaceholder(ID_A);
const PLACEHOLDER_B = pastedSecretPlaceholder(ID_B);
const SESSION = "session-3241-bg";
// The versioned writer namespace and receipt suffix (specs/bitwarden-vault-row3241.md).
const BASH_SANITIZED_OUTPUT_DIR = "bash-sanitized-v1";
const BASH_SANITIZED_RECEIPT_SUFFIX = ".receipt.json";

let base: string;
before(async () => {
  base = await mkdtemp(join(tmpdir(), "orvlet-bash-sanitized-3241-"));
});
after(async () => {
  await rm(base, { recursive: true, force: true });
});

function outputMask(value: string, id = ID_A) {
  const values = new Map([[id, value]]);
  return { createStream: () => createPastedSecretStreamMasker(values) };
}

function request(
  toolCallId: string,
  command: string,
  _outputRootDir: string,
  maxPersistedBytes?: number,
  timeoutMs = 30_000,
): ExecutionRequest {
  return {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: base,
    timeoutMs,
    outputLimit: {
      maxInlineBytes: 30_000,
      maxBufferBytes: 30_000,
      persistOutput: "always",
      ...(maxPersistedBytes === undefined ? {} : { maxPersistedBytes }),
    },
    trace: {
      traceId: "trace-3241",
      sessionId: SESSION,
      turnId: "turn-3241",
      attributes: { toolCallId },
    } as never,
  };
}

async function emitter(scriptName: string, source: string): Promise<string> {
  const path = join(base, scriptName);
  await writeFile(path, source, { encoding: "utf8", mode: 0o600 });
  return `${JSON.stringify(process.execPath)} ${JSON.stringify(path)}`;
}

const wait = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => Promise<boolean>, label: string, timeoutMs = 15_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await wait(50);
  }
  assert.fail(`timed out waiting for ${label}`);
}

function containsSecret(bytes: Buffer, value: string): boolean {
  return bytes.includes(Buffer.from(value, "utf8"));
}

async function readOptional(path: string): Promise<Buffer> {
  try {
    return await readFile(path);
  } catch {
    return Buffer.alloc(0);
  }
}

test("explicit background output is masked while running and after exit; TaskOutput without a resolver stays masked", async (t) => {
  const root = join(base, "explicit");
  const adapter = new NodeExecutionAdapter({ outputRootDir: root });
  t.after(() => adapter.close());
  // stdout first half, then a stderr second half (merged by the shell prelude), then a suffix.
  const command = await emitter(
    "explicit-3241.mjs",
    `const v=${JSON.stringify(VALUE_A)};
     process.stdout.write("stdout-prefix:" + v.slice(0, 10));
     await new Promise((r) => setTimeout(r, 150));
     process.stderr.write(v.slice(10) + ":stderr-suffix");
     process.stdout.write("\\nTAIL\\n");
     await new Promise((r) => setTimeout(r, 150));`,
  );
  const output = await adapter.runBashWithBackgroundLifecycle(
    request("tool-explicit-3241", command, root),
    { mode: "explicit" },
    { outputMask: outputMask(VALUE_A) },
  );
  assert.equal(output.kind, "backgrounded");
  if (output.kind !== "backgrounded") return;
  const task = output.task;
  assert.ok(task.outputPath, "the background task has an output path");
  assert.ok(relative(root, task.outputPath!).split(sep).includes(BASH_SANITIZED_OUTPUT_DIR), "a versioned sanitized path");

  // Inspect the real bytes while the command is still writing.
  await waitFor(async () => (await readOptional(task.outputPath!)).includes(Buffer.from("stdout-prefix:")), "live prefix");
  const live = await readOptional(task.outputPath!);
  assert.equal(containsSecret(live, VALUE_A), false, "live bytes never contain the value");
  assert.ok(live.includes(Buffer.from("{{secret:")) || live.includes(Buffer.from("stdout-prefix:")), "live bytes are readable");

  const snapshot = await adapter.waitForBackgroundTask!(task.taskId);
  assert.equal(snapshot?.status, "completed", JSON.stringify(snapshot?.error));
  const finalBytes = await readFile(task.outputPath!);
  assert.equal(containsSecret(finalBytes, VALUE_A), false, "finished bytes never contain the value");
  const text = finalBytes.toString("utf8");
  assert.match(text, /stdout-prefix:/u);
  assert.match(text, new RegExp(PLACEHOLDER_A.replace(/[{}]/gu, "\\$&"), "u"));
  assert.match(text, /stderr-suffix/u);
  assert.match(text, /TAIL/u);
  assert.ok(text.indexOf("stdout-prefix:") < text.indexOf("TAIL"), "merged ordering is preserved");
  assert.equal(containsSecret(Buffer.from(snapshot?.result?.stdout.text ?? "", "utf8"), VALUE_A), false);
  assert.equal(containsSecret(Buffer.from(snapshot?.stdoutTail ?? "", "utf8"), VALUE_A), false);
  assert.equal(snapshot?.outputSanitized, true);
  assert.ok(snapshot?.outputSanitizationGeneration);

  const liveOutput = await adapter.readBackgroundBashOutput!(task.taskId, SESSION);
  assert.equal(liveOutput.kind, "output");
  if (liveOutput.kind === "output") assert.equal(liveOutput.output.includes(VALUE_A), false);

  // A later TaskOutput projection has no resolved-value map at all.
  const taskSnapshot = {
    taskId: task.taskId,
    type: "local_bash",
    taskType: "local_bash",
    status: "completed",
    description: "fixture",
    outputFile: task.outputPath,
    outputSanitized: true,
    outputSanitizationGeneration: snapshot?.outputSanitizationGeneration,
  } as unknown as RuntimeTaskSnapshot;
  const context = {
    executionPort: adapter,
    abortSignal: new AbortController().signal,
  } as unknown as ToolExecutionContext;
  const projected = await projectTask(taskSnapshot, context);
  assert.equal(projected.output.includes(VALUE_A), false, "TaskOutput reads only sanitized bytes");
  assert.equal(projected.output.includes(PLACEHOLDER_A), true);
});

test("auto-background and Send now continue the same stream, before and after the transition", async (t) => {
  for (const mode of ["auto", "requested"] as const) {
    const root = join(base, `auto-${mode}`);
    const adapter = new NodeExecutionAdapter({ outputRootDir: root });
    t.after(() => adapter.close());
    const command = await emitter(
      `auto-${mode}-3241.mjs`,
      `const v=${JSON.stringify(VALUE_A)};
       process.stdout.write("before:" + v.slice(0, 12));
       await new Promise((r) => setTimeout(r, 600));
       process.stdout.write(":" + v.slice(12) + ":after");`,
    );
    const background = new AbortController();
    if (mode === "requested") background.abort();
    const outcome = await adapter.runBashWithBackgroundLifecycle(
      request(`tool-auto-${mode}-3241`, command, root, 10_000_000, 200),
      mode === "requested"
        ? { mode: "auto_on_timeout", backgroundSignal: background.signal }
        : { mode: "auto_on_timeout" },
      { outputMask: outputMask(VALUE_A) },
    );
    assert.equal(outcome.kind, "backgrounded", mode);
    if (outcome.kind !== "backgrounded") continue;
    const path = outcome.task.outputPath!;
    await waitFor(async () => (await readOptional(path)).includes(Buffer.from("before:")), `${mode} live prefix`);
    const live = await readOptional(path);
    assert.equal(containsSecret(live, VALUE_A), false, `${mode}: no value before the transition`);
    const snapshot = await adapter.waitForBackgroundTask!(outcome.task.taskId);
    assert.equal(snapshot?.status, "completed", `${mode}: ${JSON.stringify(snapshot?.error)}`);
    const finalBytes = await readFile(path);
    assert.equal(containsSecret(finalBytes, VALUE_A), false, `${mode}: no value after the transition`);
    assert.match(finalBytes.toString("utf8"), /before:/u);
    assert.match(finalBytes.toString("utf8"), /:after/u);
  }
});

test("a descendant that inherits the merged output descriptor is still masked", async (t) => {
  const root = join(base, "descendant");
  const adapter = new NodeExecutionAdapter({ outputRootDir: root });
  t.after(() => adapter.close());
  const writer = await emitter(
    "late-writer-3241.mjs",
    `const v=${JSON.stringify(VALUE_A)};
     await new Promise((r) => setTimeout(r, 150));
     process.stdout.write("late:" + v);`,
  );
  // The descendant inherits the merged descriptor while the root shell is still the background
  // task; the existing parent-death watchdog remains authoritative after the root shell exits.
  const command = `(${writer}) & echo root-done; sleep 1`;
  const outcome = await adapter.runBashWithBackgroundLifecycle(
    request("tool-descendant-3241", command, root),
    { mode: "explicit" },
    { outputMask: outputMask(VALUE_A) },
  );
  assert.equal(outcome.kind, "backgrounded");
  if (outcome.kind !== "backgrounded") return;
  const path = outcome.task.outputPath!;
  await waitFor(async () => (await readOptional(path)).includes(Buffer.from("late:")), "late descendant output");
  await waitFor(async () => (await readOptional(path)).includes(Buffer.from(PLACEHOLDER_A)), "late placeholder");
  const finalBytes = await readFile(path);
  assert.equal(containsSecret(finalBytes, VALUE_A), false, "the inherited descriptor is masked too");
});

test("cancellation, exit failure and the raw output limit never write a value", async (t) => {
  const cancelRoot = join(base, "cancel");
  const cancelAdapter = new NodeExecutionAdapter({ outputRootDir: cancelRoot });
  t.after(() => cancelAdapter.close());
  const sleeper = await emitter(
    "sleeper-3241.mjs",
    `const v=${JSON.stringify(VALUE_A)};
     process.stdout.write("start:" + v.slice(0, 6));
     process.stderr.write("pid:" + process.pid + "\\n");
     await new Promise((r) => setTimeout(r, 30_000));`,
  );
  const cancelled = await cancelAdapter.runBashWithBackgroundLifecycle(
    request("tool-cancel-3241", sleeper, cancelRoot),
    { mode: "explicit" },
    { outputMask: outputMask(VALUE_A) },
  );
  assert.equal(cancelled.kind, "backgrounded");
  if (cancelled.kind === "backgrounded") {
    await waitFor(async () => (await readOptional(cancelled.task.outputPath!)).includes(Buffer.from("start:")), "cancel prefix");
    const snapshot = await cancelAdapter.cancelBackgroundTask!(cancelled.task.taskId);
    assert.equal(snapshot?.status, "cancelled");
    const bytes = await readFile(cancelled.task.outputPath!);
    assert.equal(containsSecret(bytes, VALUE_A), false);
    assert.equal(await stat(cancelled.task.outputPath!).then(() => true), true);
  }

  const failureRoot = join(base, "failure");
  const failureAdapter = new NodeExecutionAdapter({ outputRootDir: failureRoot });
  t.after(() => failureAdapter.close());
  const failure = await failureAdapter.run(
    request("tool-failure-3241", `printf %s ${JSON.stringify(VALUE_A)}; exit 9`, failureRoot),
    { outputMask: outputMask(VALUE_A) },
  );
  assert.equal(failure.status, "failed");
  assert.equal(failure.exitCode, 9);
  assert.equal(failure.stdout.text.includes(VALUE_A), false);
  assert.equal(failure.stdout.text.includes(PLACEHOLDER_A), true);
  assert.ok(failure.stdout.artifactPath);
  const failureBytes = await readFile(failure.stdout.artifactPath!);
  assert.equal(containsSecret(failureBytes, VALUE_A), false);

  const limitRoot = join(base, "limit");
  const limitAdapter = new NodeExecutionAdapter({ outputRootDir: limitRoot });
  t.after(() => limitAdapter.close());
  const limited = await limitAdapter.run(
    request("tool-limit-3241", `printf %s ${JSON.stringify(VALUE_A.repeat(200))}`, limitRoot, 64),
    { outputMask: outputMask(VALUE_A) },
  );
  assert.notEqual(limited.status, "completed");
  assert.equal(JSON.stringify(limited).includes(VALUE_A), false);
  if (limited.stdout.artifactPath) {
    assert.equal(containsSecret(await readFile(limited.stdout.artifactPath), VALUE_A), false);
  }
});

test("two concurrent calls keep their own values; a zero-map run keeps the old exact bytes and path", async (t) => {
  const root = join(base, "isolation");
  const adapter = new NodeExecutionAdapter({ outputRootDir: root });
  t.after(() => adapter.close());
  const first = await adapter.runBashWithBackgroundLifecycle(
    request("tool-iso-a-3241", `printf 'a:%s:a' ${JSON.stringify(VALUE_A)}`, root),
    { mode: "explicit" },
    { outputMask: outputMask(VALUE_A, ID_A) },
  );
  const second = await adapter.runBashWithBackgroundLifecycle(
    request("tool-iso-b-3241", `printf 'b:%s:b' ${JSON.stringify(VALUE_B)}`, root),
    { mode: "explicit" },
    { outputMask: outputMask(VALUE_B, ID_B) },
  );
  assert.equal(first.kind, "backgrounded");
  assert.equal(second.kind, "backgrounded");
  if (first.kind !== "backgrounded" || second.kind !== "backgrounded") return;
  await adapter.waitForBackgroundTask!(first.task.taskId);
  await adapter.waitForBackgroundTask!(second.task.taskId);
  const firstBytes = await readFile(first.task.outputPath!);
  const secondBytes = await readFile(second.task.outputPath!);
  assert.equal(containsSecret(firstBytes, VALUE_A), false);
  assert.equal(containsSecret(secondBytes, VALUE_B), false);
  assert.equal(firstBytes.toString("utf8").includes(PLACEHOLDER_A), true);
  assert.equal(firstBytes.toString("utf8").includes(PLACEHOLDER_B), false, "no cross-call masking authority");
  assert.equal(secondBytes.toString("utf8").includes(PLACEHOLDER_B), true);
  assert.equal(secondBytes.toString("utf8").includes(PLACEHOLDER_A), false);
  assert.notEqual(
    (await stat(first.task.outputPath! + BASH_SANITIZED_RECEIPT_SUFFIX)).size,
    0,
  );

  // No mask is the existing ordinary Bash path: same bytes, old location, no receipt.
  const plain = await adapter.runBashWithBackgroundLifecycle(
    request("tool-plain-3241", "printf 'plain:bytes:3241'", root),
    { mode: "explicit" },
  );
  assert.equal(plain.kind, "backgrounded");
  if (plain.kind !== "backgrounded") return;
  await adapter.waitForBackgroundTask!(plain.task.taskId);
  const plainBytes = await readFile(plain.task.outputPath!);
  assert.equal(plainBytes.toString("utf8"), "plain:bytes:3241");
  assert.equal(relative(root, plain.task.outputPath!).split(sep).includes(BASH_SANITIZED_OUTPUT_DIR), false);
  assert.equal(
    await stat(plain.task.outputPath! + BASH_SANITIZED_RECEIPT_SUFFIX).then(() => true, () => false),
    false,
  );

  // An explicitly empty mask is a byte-exact passthrough (binary included).
  const emptyMask = { createStream: () => createPastedSecretStreamMasker(new Map()) };
  const binary = await adapter.run(
    request("tool-empty-mask-3241", "printf '\\000\\001\\377binary'", root),
    { outputMask: emptyMask },
  );
  assert.equal(binary.status, "completed");
  assert.ok(binary.stdout.artifactPath);
  assert.deepEqual(
    await readFile(binary.stdout.artifactPath!),
    Buffer.from([0, 1, 255, 0x62, 0x69, 0x6e, 0x61, 0x72, 0x79]),
  );
});

test("a marked sanitized output without a valid receipt fails closed; unmarked historical output stays readable", async (t) => {
  const root = join(base, "provenance");
  const adapter = new NodeExecutionAdapter({ outputRootDir: root });
  t.after(() => adapter.close());
  const command = `printf 'secret:%s' ${JSON.stringify(VALUE_A)}`;
  const output = await adapter.run(
    request("tool-prov-3241", command, root),
    { outputMask: outputMask(VALUE_A) },
  );
  assert.equal(output.status, "completed");
  const path = output.stdout.artifactPath!;
  assert.ok(output.stdout.sanitized);
  const generation = output.stdout.sanitizationGeneration!;
  assert.ok(generation);

  // The receipt is the writer's provenance. Removing it must not expose a fallback.
  await rm(path + BASH_SANITIZED_RECEIPT_SUFFIX, { force: true });
  const conflictTask = {
    taskId: "historical-conflict-3241",
    type: "local_bash",
    taskType: "local_bash",
    status: "completed",
    description: "fixture",
    outputFile: path,
    outputSanitized: true,
    outputSanitizationGeneration: generation,
  } as unknown as RuntimeTaskSnapshot;
  const context = { executionPort: adapter, abortSignal: new AbortController().signal } as unknown as ToolExecutionContext;
  const projected = await projectTask(conflictTask, context);
  assert.equal(projected.output.includes(VALUE_A), false, "unverified sanitized output is not served");
  assert.doesNotMatch(projected.output, /secret:/u);

  // An unmarked historical file keeps the existing behavior and bytes.
  const historical = join(base, "historical-3241.log");
  await writeFile(historical, "old plain output", "utf8");
  const oldTask = {
    taskId: "historical-plain-3241",
    type: "local_bash",
    taskType: "local_bash",
    status: "completed",
    description: "fixture",
    outputFile: historical,
  } as unknown as RuntimeTaskSnapshot;
  const oldProjection = await projectTask(oldTask, context);
  assert.equal(oldProjection.output, "old plain output");
});
