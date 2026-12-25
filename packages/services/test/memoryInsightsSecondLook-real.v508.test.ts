// Run with (opt-in; a REAL cached local chat model, nothing is downloaded):
//   ORVLET_V508_MODEL=<cached model id fragment> ORVLET_ENGINE_EXECUTABLE=<orvlet-engine> [ORVLET_V508_RECEIPT=<file.json>]
//   pnpm exec tsx --test packages/services/test/memoryInsightsSecondLook-real.v508.test.ts
// Rows 1653, 1660 and 1644 against a real local model served by the Orvlet Engine on loopback:
// the insights Generate section, a memory reorganization over five recorded tasks, and a Second
// look review of an edit-without-tests turn and of a clean turn. Every fetch is recorded and must
// go to the loopback engine.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import test from "node:test";
import { startOrvletEngineProcess } from "../../desktop/src/main/orvletEngineProcess.ts";
import { createOpenAiCompatibleCompletion } from "../src/captions/timedCaptionRoutes.js";
import { analyzeTaskHistory, generateInsightsObservations, renderInsightsReportHtml, type InsightsTask } from "../src/insights/taskHistoryInsights.ts";
import { acceptReorganizeCandidate, readMemoryFolder, runMemoryReorganizeJob } from "../src/memory/memoryReorganize.ts";
import { createReadOnlyReviewerCompletion, deriveSecondLookTurn, reviewTurn } from "../src/second-look/secondLook.ts";

const env = process.env;
const modelMatch = env.ORVLET_V508_MODEL;
const engineExecutable = env.ORVLET_ENGINE_EXECUTABLE ?? resolve(import.meta.dirname, "../../desktop/native/orvlet-engine/.build/release/orvlet-engine");
const skip = !modelMatch ? "set ORVLET_V508_MODEL to run against a real local model" : !existsSync(engineExecutable) ? `no Orvlet Engine at ${engineExecutable}` : false;

const T0 = new Date(2026, 9, 19, 9, 0).getTime();
const minute = 60_000;
const recordedTasks: Array<{ taskId: string; title: string; text: string }> = [
  { taskId: "task-1", title: "Fix flaky upload test", text: "User: the upload test is flaky. Assistant: fixed a race; we run tests with pnpm test." },
  { taskId: "task-2", title: "Add retry to uploads", text: "User: uploads must retry three times with backoff. Assistant: added retry with exponential backoff in src/upload.ts." },
  { taskId: "task-3", title: "Release process", text: "User: releases are cut from release/* branches and tagged vX.Y.Z. Assistant: noted." },
  { taskId: "task-4", title: "Test command", text: "User: always run pnpm test before committing. Assistant: understood, I will run pnpm test first." },
  { taskId: "task-5", title: "Lint setup", text: "User: lint with pnpm lint (oxlint). Assistant: ran pnpm lint, clean." },
];

test("real local model: insights Generate, memory reorganization over five tasks, and Second look", { skip, timeout: 30 * 60_000 }, async () => {
  const work = await mkdtemp(join(tmpdir(), "orvlet-v508-real-"));
  const token = randomBytes(32).toString("hex");
  const fetchedUrls: string[] = [];
  const realFetch = globalThis.fetch;
  globalThis.fetch = ((input: Parameters<typeof fetch>[0], init?: Parameters<typeof fetch>[1]) => {
    fetchedUrls.push(String(input instanceof Request ? input.url : input));
    return realFetch(input, init);
  }) as typeof fetch;
  const engine = await startOrvletEngineProcess({
    executablePath: engineExecutable,
    token,
    engineOptions: { home: env.HOME!, stateDirectory: join(work, "engine-state"), promptReuse: false, idleUnloadSeconds: 0 } as never,
    logger: { info() {}, warn() {} } as never,
    startTimeoutMs: 120_000,
  });
  const receipt: Record<string, unknown> = { model: modelMatch };
  try {
    const models = (await engine.request("listModels")) as Array<{ id: string }>;
    const found = models.find((candidate) => candidate.id.includes(modelMatch!));
    assert.ok(found, `a cached model matching ${modelMatch} is required; nothing is downloaded`);
    receipt.modelId = found.id;
    await engine.request("load", { model: found.id, contextTokens: 8_192 }, { timeoutMs: 600_000 });
    const baseUrl = `http://127.0.0.1:${engine.port}/v1`;
    const complete = createOpenAiCompatibleCompletion({ baseUrl, token, model: found.id, maxTokens: 1_200, timeoutMs: 600_000 });

    // Row 1653: the report counts, then Generate with the real model.
    const insightsTasks: InsightsTask[] = recordedTasks.map((task, index) => ({
      taskId: task.taskId,
      project: index < 3 ? "payments" : "tooling",
      title: task.title,
      createdAt: T0 + index * 60 * minute,
      updatedAt: T0 + index * 60 * minute + 20 * minute,
      messages: [
        { info: { role: "user", time: { created: T0 + index * 60 * minute } }, parts: [{ type: "text", text: task.text }] },
        {
          info: { role: "assistant" },
          parts: [
            { type: "tool", tool: "Bash", state: { status: index === 0 ? "error" : "completed", input: { command: "pnpm test" }, error: "1 failing", startedAt: T0 + index * 60 * minute + 5 * minute, completedAt: T0 + index * 60 * minute + 6 * minute } },
          ],
        },
      ],
    }));
    insightsTasks.push({ taskId: "temp", project: "payments", title: "temporary", createdAt: T0, updatedAt: T0, temporary: true, messages: [] });
    const report = analyzeTaskHistory(insightsTasks, { now: T0 + 6 * 60 * minute });
    assert.equal(report.tasksAnalysed, 5);
    assert.equal(report.excluded.temporary, 1);
    assert.deepEqual(report.projects.map((item) => [item.project, item.tasks]), [["payments", 3], ["tooling", 2]]);
    assert.deepEqual(report.commands[0], { command: "pnpm test", runs: 5, failures: 1 });
    assert.doesNotMatch(renderInsightsReportHtml(report), /Observations/u);
    const generateStarted = performance.now();
    const observations = await generateInsightsObservations(report, complete);
    receipt.insights = { observations, ms: Math.round(performance.now() - generateStarted), counts: { tasks: report.tasksAnalysed, projects: report.projects } };
    assert.ok(observations.observations.length + observations.suggestions.length > 0);
    assert.match(renderInsightsReportHtml(report, observations), /<h2>Observations<\/h2>/u);

    // Row 1660: reorganize over five recorded tasks.
    const memoryDir = join(work, "memory");
    await mkdir(memoryDir);
    await writeFile(join(memoryDir, "test-command.md"), "---\nname: test-command\ndescription: How to run tests\nmetadata:\n  type: project\n---\n\nRun the tests with pnpm test.\n");
    await writeFile(join(memoryDir, "tests-before-commit.md"), "---\nname: tests-before-commit\ndescription: Run tests before committing\nmetadata:\n  type: feedback\n---\n\nAlways run pnpm test before a commit.\n");
    await writeFile(join(memoryDir, "MEMORY.md"), "- [test-command](test-command.md) — tests\n- [tests-before-commit](tests-before-commit.md) — before commit\n");
    const before = await readMemoryFolder(memoryDir);
    const beforeBytes = await readFile(join(memoryDir, "test-command.md"));
    const reorganizeStarted = performance.now();
    const candidate = await runMemoryReorganizeJob({ memoryDir, tasks: recordedTasks, complete, instructions: "Merge duplicates about tests." });
    receipt.reorganize = { ms: Math.round(performance.now() - reorganizeStarted), diff: candidate.diff.map((entry) => ({ kind: entry.kind, name: entry.name, sources: entry.sources, before: entry.before })) };
    assert.equal((await readMemoryFolder(memoryDir)).digest, before.digest, "memory byte-identical until Accept");
    assert.deepEqual(await readFile(join(memoryDir, "test-command.md")), beforeBytes);
    const added = candidate.diff.filter((entry) => entry.kind === "new");
    for (const entry of added) assert.ok(entry.sources.length > 0 && entry.sources.every((id) => recordedTasks.some((task) => task.taskId === id)), `new entry ${entry.name} links a source task`);
    const firstApplicable = candidate.diff.find((entry) => entry.kind !== "unchanged" && entry.kind !== "removed");
    assert.ok(firstApplicable, "the model proposed at least one change");
    const accepted = await acceptReorganizeCandidate({ memoryDir, jobId: candidate.jobId, entryIds: [firstApplicable.id] });
    receipt.reorganizeAccepted = { entry: firstApplicable.id, ...accepted };
    assert.deepEqual(accepted.written, [firstApplicable.name]);

    // Row 1644: Second look on a real model, no tools in the request.
    const reviewer = createReadOnlyReviewerCompletion({ baseUrl, token, model: found.id, maxTokens: 600, timeoutMs: 600_000 });
    const skipped = deriveSecondLookTurn({
      workspaceKey: work,
      taskId: "t1",
      turnId: "u1",
      userRequest: "Add retry with backoff to src/upload.ts.",
      parts: [
        { type: "tool", tool: "Edit", state: { status: "completed", input: { file_path: "src/upload.ts" } } },
        { type: "text", text: "I added retry with exponential backoff to src/upload.ts. Done." },
      ],
    });
    const skippedOutcome = await reviewTurn(skipped, reviewer);
    const clean = deriveSecondLookTurn({
      workspaceKey: work,
      taskId: "t1",
      turnId: "u2",
      userRequest: "Add retry with backoff to src/upload.ts and run the tests.",
      parts: [
        { type: "tool", tool: "Edit", state: { status: "completed", input: { file_path: "src/upload.ts" } } },
        { type: "tool", tool: "Edit", state: { status: "completed", input: { file_path: "test/upload.test.ts" } } },
        { type: "tool", tool: "Bash", state: { status: "completed", input: { command: "pnpm test upload" }, output: "12 passed" } },
        { type: "text", text: "Added retry with backoff and a test; pnpm test upload passed (12 tests)." },
      ],
    });
    const cleanOutcome = await reviewTurn(clean, reviewer);
    receipt.secondLook = { skipped: skippedOutcome, clean: cleanOutcome };
    assert.ok(skippedOutcome.note, "the edit-without-tests turn produces a note");
    assert.match(skippedOutcome.note!.text, /test/iu);
    assert.equal(cleanOutcome.note, null, "the clean turn produces no note");
    assert.equal(skippedOutcome.refusedToolCall || cleanOutcome.refusedToolCall, false);

    const nonLoopback = fetchedUrls.filter((url) => !url.startsWith(`http://127.0.0.1:${engine.port}/`));
    receipt.fetches = { total: fetchedUrls.length, nonLoopback };
    assert.deepEqual(nonLoopback, [], "no request leaves the Mac");
  } finally {
    globalThis.fetch = realFetch;
    await engine.stop().catch(() => undefined);
    if (env.ORVLET_V508_RECEIPT) await writeFile(env.ORVLET_V508_RECEIPT, `${JSON.stringify(receipt, null, 2)}\n`);
    await rm(work, { recursive: true, force: true });
  }
});
