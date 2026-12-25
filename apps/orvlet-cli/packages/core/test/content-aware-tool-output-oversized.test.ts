// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/content-aware-tool-output-oversized.test.ts
// Saved outputs too large to reduce in memory and finished background task files
// (specs/local-model-agent-aids.md, "Oversized output"): a streaming SHA-256, a bounded log view
// keeping errors scattered through the file, and exact ReadToolOutput ranges by streaming.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { once } from "node:events";
import { serializeOutput } from "../src/tool/executor/result-serialization.ts";
import { WHOLE_OUTPUT_REDUCTION_MAX_BYTES } from "../src/tool/executor/result-serialization-whole-output.ts";
import { createReadToolOutputToolEntry, ToolOutputIndex } from "../src/tool/tool-output-retrieval.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { taskOutputToolEntry } from "../src/tool/handlers/task-output.ts";
import type { ToolExecutionContext } from "../src/tool/types.ts";
import type { ToolExecutorDeps } from "../src/tool/executor/types.ts";

const model = (contextWindow: number) => ({ properties: { contextWindow } }) as never;
const context = (contextWindow: number) =>
  ({ toolCallId: "call_r", traceId: "t", abortSignal: new AbortController().signal, model: model(contextWindow) }) as unknown as ToolExecutionContext;

/** About `targetBytes` of build log with an error, a stack frame and a failing test every `every` lines. */
async function writeOversizedLog(path: string, targetBytes: number, every: number): Promise<{ errors: Map<number, string>; lines: number; sha256: string }> {
  const out = createWriteStream(path);
  const hash = createHash("sha256");
  const errors = new Map<number, string>();
  let bytes = 0;
  let line = 0;
  while (bytes < targetBytes) {
    line += 1;
    let text = `[build] step ${line}: compiled module_${line % 997}.ts in ${line % 53} ms, cache hit ratio 0.${line % 89}`;
    if (line % every === 0) {
      const kind = (line / every) % 3;
      text = kind === 0 ? `ERROR: shard ${line} failed to link: undefined reference to 'init_${line}'` : kind === 1 ? `    at Worker.run (src/worker-${line}.ts:${line % 400}:7)` : `FAIL src/suite-${line}.test.ts`;
      errors.set(line, text);
    }
    const chunk = `${text}\n`;
    bytes += Buffer.byteLength(chunk);
    hash.update(chunk);
    if (!out.write(chunk)) await once(out, "drain");
  }
  out.end();
  await once(out, "finish");
  return { errors, lines: line, sha256: hash.digest("hex") };
}

function bashOutputFor(path: string, bytes: number) {
  return {
    stdout: "(first 30,000 bytes kept inline)",
    stderr: "",
    exitCode: 1,
    interrupted: false,
    isImage: false,
    status: "failed",
    stdoutTruncated: true,
    stdoutBytes: bytes,
    stdoutPersistedOutputPath: path,
    stdoutPersistedOutputSize: bytes,
    persistedOutputPath: path,
    rawOutputPath: path,
    persistedOutputSize: bytes,
  };
}

test("an output over 16 MiB is hashed by streaming, every scattered error survives, and ranges come back exact", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-oversized-"));
  try {
    const path = join(dir, "stdout.txt");
    const log = await writeOversizedLog(path, WHOLE_OUTPUT_REDUCTION_MAX_BYTES + 4 * 1024 * 1024, 30_000);
    const bytes = (await stat(path)).size;
    assert.ok(bytes > WHOLE_OUTPUT_REDUCTION_MAX_BYTES);
    const index = new ToolOutputIndex();
    const deps = { sessionId: "s", toolOutputIndex: index } as unknown as ToolExecutorDeps;
    const result = await serializeOutput(deps, bashOutputFor(path, bytes), bashToolEntry, { traceId: "t" } as never, "call_big", new AbortController().signal, model(32_768));
    assert.ok(Buffer.byteLength(result.content, "utf8") <= 16_384, `view bytes ${Buffer.byteLength(result.content, "utf8")}`);
    assert.match(result.content, /read as a stream because the file is too large to hold/);
    assert.ok(result.content.includes(`Original: sha256 ${log.sha256}, ${log.lines} lines`));
    for (const [lineNumber, text] of log.errors) assert.ok(result.content.includes(`L${lineNumber}: ${text}`), `L${lineNumber} kept`);
    assert.equal(result.reduction?.sha256, log.sha256);
    assert.equal(result.reduction?.criticalLines, log.errors.size);
    assert.equal(result.reduction?.omittedCriticalLines, 0);
    assert.ok((result.reduction?.originalTokens ?? 0) > 5_000_000);
    assert.equal(index.get(log.sha256), path);

    const entry = createReadToolOutputToolEntry(async (sha) => index.get(sha));
    const [first] = log.errors.keys();
    const range = (await entry.handler({ sha256: log.sha256, start_line: first! - 1, end_line: first! + 1 }, context(32_768))) as { content: string; totalLines: number };
    assert.equal(range.totalLines, log.lines);
    const middle = range.content.split("\n");
    assert.equal(middle.length, 3);
    assert.equal(middle[1], log.errors.get(first!));
    // The whole output cannot fit one result: refused with a size, after the hash was verified.
    await assert.rejects(entry.handler({ sha256: log.sha256 }, context(32_768)), /more than the \d+ bytes one result may use/);
    // A changed byte anywhere is refused with no content.
    const handle = await import("node:fs/promises").then((fs) => fs.open(path, "r+"));
    await handle.write("X", bytes - 10);
    await handle.close();
    await assert.rejects(entry.handler({ sha256: log.sha256, start_line: 1, end_line: 2 }, context(32_768)), /changed since it was recorded: it now hashes to [0-9a-f]{64}, not [0-9a-f]{64}\. Nothing was returned\./);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("ReadToolOutput returns the whole original byte for byte, trailing newlines included", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-whole-"));
  try {
    const content = "alpha\r\nbeta\n\ngamma\n\n\n";
    const path = join(dir, "out.txt");
    await writeFile(path, content);
    const hash = createHash("sha256").update(content).digest("hex");
    const entry = createReadToolOutputToolEntry(async () => path);
    const whole = (await entry.handler({ sha256: hash }, context(32_768))) as { content: string; totalLines: number; endLine: number };
    assert.equal(whole.content, content);
    assert.equal(whole.totalLines, 4);
    const range = (await entry.handler({ sha256: hash, start_line: 2, end_line: 9 }, context(32_768))) as { content: string; endLine: number };
    assert.equal(range.content, "beta\n\ngamma");
    assert.equal(range.endLine, 4);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a finished background task's output file is reduced and hashed whole; a running one is not", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-task-"));
  try {
    const path = join(dir, "task.log");
    const lines = Array.from({ length: 4_000 }, (_, index) => (index === 3_100 ? "Error: migration 0042 failed: relation users already exists" : `migrating step ${index}`));
    const content = `${lines.join("\n")}\n`;
    await writeFile(path, content);
    const task = (status: string) => ({
      retrieval_status: "success",
      task: { task_id: "b1", task_type: "local_bash", status, description: "migrate", output: content.slice(-2_000), exitCode: 1, outputFile: path },
    });
    const index = new ToolOutputIndex();
    const deps = { sessionId: "s", toolOutputIndex: index } as unknown as ToolExecutorDeps;
    const done = await serializeOutput(deps, task("failed"), taskOutputToolEntry, { traceId: "t" } as never, "call_t", new AbortController().signal, model(32_768));
    assert.match(done.content, /^<retrieval_status>success<\/retrieval_status>[\s\S]*<status>failed<\/status>[\s\S]*<output>\n<persisted-output>/);
    assert.ok(done.content.includes("L3101: Error: migration 0042 failed: relation users already exists"));
    const hash = createHash("sha256").update(content).digest("hex");
    assert.equal(done.reduction?.sha256, hash);
    assert.equal(index.get(hash), path);
    assert.equal(done.artifactPath, path);
    // While the task runs, its file is still growing: no hash is given for it.
    const running = await serializeOutput(deps, task("running"), taskOutputToolEntry, { traceId: "t" } as never, "call_t2", new AbortController().signal, model(32_768));
    assert.notEqual(running.reduction?.sha256, hash);
    assert.equal(await readFile(path, "utf8"), content);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
