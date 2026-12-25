// Run with: pnpm exec tsx --test packages/services/test/memoryInsightsSecondLook.v508.test.ts
// Rows 1653 (specs/task-history-insights.md), 1660 (specs/memory-reorganize.md) and 1644
// (specs/second-look.md) with scripted model completions. The real-model runs are in
// memoryInsightsSecondLook-real.v508.test.ts.
import assert from "node:assert/strict";
import { mkdtemp, readFile, readdir, rm, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  analyzeTaskHistory,
  generateInsightsObservations,
  renderInsightsReportHtml,
  saveInsightsReport,
  type InsightsTask,
} from "../src/insights/taskHistoryInsights.ts";
import {
  acceptReorganizeCandidate,
  discardReorganizeCandidate,
  readMemoryFolder,
  readReorganizeCandidate,
  runMemoryReorganizeJob,
} from "../src/memory/memoryReorganize.ts";
import {
  createReadOnlyReviewerCompletion,
  createSecondLookController,
  deriveSecondLookTurn,
  reviewTurn,
  skippedTestsHint,
} from "../src/second-look/secondLook.ts";

const T0 = new Date(2026, 9, 19, 9, 0).getTime(); // Monday 09:00 local
const minute = 60_000;
const tool = (name: string, status: "completed" | "error", at: number, input: Record<string, unknown>, error?: string) => ({
  type: "tool",
  tool: name,
  state: { status, input, startedAt: at, completedAt: at + minute, ...(error ? { error } : {}) },
});

function tasks(): InsightsTask[] {
  return [
    {
      taskId: "t1",
      project: "payments",
      title: "Fix flaky upload test",
      createdAt: T0,
      updatedAt: T0 + 40 * minute,
      messages: [
        { info: { role: "user", time: { created: T0 } }, parts: [{ type: "text", text: "Fix the flaky upload test" }] },
        {
          info: { role: "assistant", time: { created: T0 + minute } },
          parts: [
            tool("Bash", "completed", T0 + 2 * minute, { command: "pnpm test upload" }),
            tool("Bash", "error", T0 + 5 * minute, { command: "pnpm test upload" }, "Command failed: 1 test failed"),
            tool("Edit", "completed", T0 + 10 * minute, { file_path: "/p/src/upload.ts" }),
            tool("Bash", "error", T0 + 12 * minute, { command: "rm -rf dist" }, "Denied by the user"),
            tool("Bash", "completed", T0 + 39 * minute, { command: "pnpm test upload" }),
          ],
        },
      ],
    },
    {
      taskId: "t2",
      project: "website",
      title: "Write release notes",
      createdAt: T0 + 24 * 60 * minute,
      updatedAt: T0 + 24 * 60 * minute + 10 * minute,
      messages: [{ info: { role: "user", time: { created: T0 + 24 * 60 * minute } }, parts: [{ type: "text", text: "Draft notes" }, tool("Read", "completed", T0 + 24 * 60 * minute + 5 * minute, { file_path: "/w/CHANGELOG.md" })] }],
    },
    { taskId: "t3", project: "payments", title: "Temporary question", createdAt: T0, updatedAt: T0, temporary: true, messages: [] },
    {
      taskId: "t4",
      project: "personal",
      title: "Notes about my therapy schedule",
      createdAt: T0,
      updatedAt: T0,
      messages: [{ info: { role: "user" }, parts: [{ type: "text", text: "therapy on Thursdays" }] }],
    },
  ];
}

test("insights count projects, tools, commands, failures and approvals; temporary and sensitive tasks are absent", () => {
  const report = analyzeTaskHistory(tasks(), { now: T0 + 3 * 24 * 60 * minute, sensitiveTopics: ["therapy"] });
  assert.equal(report.tasksAnalysed, 2);
  assert.deepEqual(report.excluded, { temporary: 1, sensitive: 1 });
  assert.deepEqual(report.projects.map((item) => item.project), ["payments", "website"]);
  assert.equal(report.projects[0]!.tasks, 1);
  assert.ok(report.projects[0]!.activeMinutes >= 30 && report.projects[0]!.activeMinutes <= 40);
  assert.deepEqual(report.tools.find((item) => item.tool === "Bash"), { tool: "Bash", calls: 4, failures: 1 });
  assert.deepEqual(report.commands[0], { command: "pnpm test", runs: 3, failures: 1 });
  assert.deepEqual(report.frequentFailures, [{ tool: "Bash: pnpm test", count: 1, example: "Command failed: 1 test failed" }]);
  assert.deepEqual(report.approvalFriction, { denied: 1, byTool: [{ tool: "Bash", denied: 1 }] });
  assert.equal(report.activeDays[1], 1, "Monday");
  assert.equal(report.activeDays[2], 1, "Tuesday");
  assert.ok(report.activeHours[9]! >= 2);
  const html = renderInsightsReportHtml(report);
  assert.match(html, /default-src 'none'/u);
  assert.doesNotMatch(html, /therapy|Temporary question|<script/iu);
  assert.doesNotMatch(html, /Observations/u, "no model section before Generate");
});

test("Generate sends aggregates only and adds the model section; the report saves locally without overwriting", async (t) => {
  const report = analyzeTaskHistory(tasks(), { now: T0, sensitiveTopics: ["therapy"] });
  const seen: string[] = [];
  const observations = await generateInsightsObservations(report, async ({ user }) => {
    seen.push(user);
    return '<think>x</think>{"observations":["Most time goes to the payments project."],"suggestions":[{"kind":"instruction","text":"Run pnpm test before finishing."}]}';
  });
  assert.equal(seen.length, 1);
  assert.doesNotMatch(seen[0]!, /Fix the flaky upload test|Command failed/u, "no transcript text or failure text reaches the model");
  const html = renderInsightsReportHtml(report, observations);
  assert.match(html, /Most time goes to the payments project\./u);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-insights-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const first = await saveInsightsReport(dir, html, T0);
  const second = await saveInsightsReport(dir, html, T0);
  assert.notEqual(first, second);
  assert.equal((await readdir(dir)).length, 2);
  await assert.rejects(generateInsightsObservations(report, async () => "no json"), /usable/u);
});

async function memoryFixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), "orvlet-memory-reorg-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dir = join(root, "memory");
  await mkdir(dir);
  const file = (name: string, description: string, body: string) =>
    writeFile(join(dir, `${name}.md`), `---\nname: ${name}\ndescription: ${description}\nmetadata:\n  type: project\n---\n\n${body}\n`);
  await file("test-command", "How to run tests", "Run pnpm test.");
  await file("test-runner", "Test runner", "Tests use node:test via tsx.");
  await file("old-deploy", "Deploy steps", "Deploy with the retired script.");
  await writeFile(join(dir, "MEMORY.md"), "- [test-command](test-command.md) — tests\n- [test-runner](test-runner.md) — runner\n- [old-deploy](old-deploy.md) — deploy\n");
  return dir;
}

const MODEL_SET = JSON.stringify({
  memories: [
    { name: "testing", description: "How tests run", type: "project", body: "Run pnpm test; tests use node:test via tsx.", sources: ["task-a"], from: ["test-command", "test-runner"] },
    { name: "release-branch", description: "Release branches", type: "project", body: "Releases are cut from release/*.", sources: ["task-b"], from: [] },
    { name: "made-up", description: "No source", body: "Unsupported fact.", sources: ["not-selected"], from: [] },
  ],
});

test("reorganize writes a candidate beside memory, keeps memory byte-identical, and accepts only chosen entries", async (t) => {
  const dir = await memoryFixture(t);
  const before = await readMemoryFolder(dir);
  const beforeIndex = await readFile(join(dir, "MEMORY.md"), "utf8");
  const candidate = await runMemoryReorganizeJob({
    memoryDir: dir,
    tasks: [
      { taskId: "task-a", title: "Testing", text: "We run pnpm test." },
      { taskId: "task-b", title: "Release", text: "Cut releases from release/*." },
      { taskId: "task-c", title: "Temporary", text: "secret", temporary: true },
    ],
    complete: async ({ user }) => {
      assert.doesNotMatch(user, /"task-c"/u, "temporary tasks are never read");
      return MODEL_SET;
    },
  });
  assert.deepEqual(candidate.taskIds, ["task-a", "task-b"]);
  assert.deepEqual(candidate.diff.map((entry) => [entry.kind, entry.name, entry.sources]), [
    ["merged", "testing", ["task-a"]],
    ["new", "release-branch", ["task-b"]],
    ["removed", "old-deploy", []],
  ]);
  assert.equal((await readMemoryFolder(dir)).digest, before.digest, "memory unchanged until Accept");
  assert.equal(await readFile(join(dir, "MEMORY.md"), "utf8"), beforeIndex);
  assert.ok(await readReorganizeCandidate(dir, candidate.jobId));

  const result = await acceptReorganizeCandidate({ memoryDir: dir, jobId: candidate.jobId, entryIds: ["c0"] });
  assert.deepEqual(result, { written: ["testing"], archived: ["test-command", "test-runner"] });
  const after = await readMemoryFolder(dir);
  assert.deepEqual(after.files.map((file) => file.name).sort(), ["old-deploy", "testing"], "the unchosen removal and the unchosen new entry were not applied");
  assert.deepEqual((await readdir(join(dir, "archive"))).sort(), ["test-command.md", "test-runner.md"]);
  const index = await readFile(join(dir, "MEMORY.md"), "utf8");
  assert.match(index, /\[testing\]\(testing\.md\)/u);
  assert.doesNotMatch(index, /test-command\.md|test-runner\.md/u);
  assert.match(index, /old-deploy\.md/u);
  assert.equal(await readReorganizeCandidate(dir, candidate.jobId), null);
});

test("cancel leaves no candidate; discard removes it; a changed folder refuses Accept", async (t) => {
  const dir = await memoryFixture(t);
  const controller = new AbortController();
  await assert.rejects(
    runMemoryReorganizeJob({
      memoryDir: dir,
      tasks: [{ taskId: "task-a", title: "Testing", text: "x" }],
      complete: async () => {
        controller.abort();
        return MODEL_SET;
      },
      signal: controller.signal,
    }),
  );
  await assert.rejects(readdir(join(dir, "..", ".memory-candidates")).then((entries) => (entries.length ? entries : Promise.reject(new Error("empty")))));
  const candidate = await runMemoryReorganizeJob({ memoryDir: dir, tasks: [{ taskId: "task-a", title: "Testing", text: "x" }], complete: async () => MODEL_SET });
  await writeFile(join(dir, "new-note.md"), "---\nname: new-note\n---\n\nAdded meanwhile.\n");
  await assert.rejects(acceptReorganizeCandidate({ memoryDir: dir, jobId: candidate.jobId, entryIds: "all" }), /changed after the job/u);
  await discardReorganizeCandidate(dir, candidate.jobId);
  assert.equal(await readReorganizeCandidate(dir, candidate.jobId), null);
  await assert.rejects(runMemoryReorganizeJob({ memoryDir: dir, tasks: [], complete: async () => MODEL_SET }), /at least one/u);
});

const editTurnParts = [
  { type: "tool", tool: "Edit", state: { status: "completed", input: { file_path: "src/upload.ts" } } },
  { type: "tool", tool: "Bash", state: { status: "completed", input: { command: "git diff --stat" } } },
  { type: "text", text: "I changed the retry logic." },
];

test("a turn that edits code without tests yields the hint; the reviewer request has no tools; tool calls are refused", async () => {
  const turn = deriveSecondLookTurn({ workspaceKey: "/p", taskId: "t1", turnId: "u1", userRequest: "Make uploads retry", parts: editTurnParts });
  assert.deepEqual(skippedTestsHint(turn), ["src/upload.ts"]);
  const bodies: Array<Record<string, unknown>> = [];
  const fakeFetch = (async (_url: string, init: { body: string }) => {
    bodies.push(JSON.parse(init.body));
    return new Response(JSON.stringify({ choices: [{ message: { content: "", tool_calls: [{ function: { name: "Bash" } }] } }], usage: { prompt_tokens: 120, completion_tokens: 9 } }));
  }) as unknown as typeof fetch;
  const reviewer = createReadOnlyReviewerCompletion({ baseUrl: "http://127.0.0.1:1/v1", model: "m", fetch: fakeFetch });
  const outcome = await reviewTurn(turn, reviewer);
  assert.equal(outcome.note, null);
  assert.equal(outcome.refusedToolCall, true);
  assert.deepEqual(outcome.usage, { promptTokens: 120, completionTokens: 9 });
  assert.equal("tools" in bodies[0]!, false);
  assert.equal("tool_choice" in bodies[0]!, false);
  const clean = deriveSecondLookTurn({
    workspaceKey: "/p",
    taskId: "t1",
    turnId: "u2",
    userRequest: "Make uploads retry",
    parts: [...editTurnParts, { type: "tool", tool: "Bash", state: { status: "completed", input: { command: "pnpm test upload" } } }],
  });
  assert.deepEqual(skippedTestsHint(clean), []);
});

test("the controller shows at most one note, honours dismissal and stops when turned off", async () => {
  let enabled = true;
  const notes: string[] = [];
  const controller = createSecondLookController({
    isEnabled: () => enabled,
    complete: async () => ({ text: '{"note":"Tests were not run after editing src/upload.ts.","kind":"skipped-tests"}', attemptedToolCall: false, usage: { promptTokens: 50, completionTokens: 12 } }),
    onNote: (_task, outcome) => notes.push(outcome.note?.text ?? "none"),
  });
  const turn = deriveSecondLookTurn({ workspaceKey: "/p", taskId: "t1", turnId: "u1", userRequest: "x", parts: editTurnParts });
  const first = await controller.turnFinished(turn);
  assert.equal(first?.note?.kind, "skipped-tests");
  controller.dismiss(first!.note!.id);
  assert.equal((await controller.turnFinished(turn))?.note, null, "a dismissed note is not shown again");
  enabled = false;
  assert.equal(await controller.turnFinished(turn), null);
  assert.deepEqual(notes, ["Tests were not run after editing src/upload.ts."]);
  // Turning off during a review drops its result.
  enabled = true;
  let release!: () => void;
  const slow = createSecondLookController({
    isEnabled: () => enabled,
    complete: () => new Promise((resolve) => (release = () => resolve({ text: '{"note":"late"}', attemptedToolCall: false }))),
    onNote: () => notes.push("late"),
  });
  const pending = slow.turnFinished(turn);
  enabled = false;
  slow.stopWorkspace("/p");
  release();
  assert.equal(await pending, null);
  assert.equal(notes.includes("late"), false);
});
