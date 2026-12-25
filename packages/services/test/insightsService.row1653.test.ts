// Run with: pnpm exec tsx --test packages/services/test/insightsService.row1653.test.ts
// Row 1653 (specs/task-history-insights.md, "Host and Settings"): the Host reads the project's saved
// tasks, leaves out hidden and sensitive ones, Generate goes through generateWorkspaceText without
// tools and with the aggregate only, contradicting claims are dropped, and Save writes a new file.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { contradictionOf, groundInsightsObservations } from "../src/insights/insightsGrounding.ts";
import { createInsightsService } from "../src/insights/insightsService.ts";
import { projectMemoryDir } from "../src/memory/projectHistoryHost.ts";
import { assistantMessage, bash, createFakeHistoryAgent, SELECTION, userMessage } from "./historyHostFakes.ts";

// Monday 2026-10-19 09:00 local time, and Tuesday.
const MON = new Date(2026, 9, 19, 9, 0).getTime();
const TUE = new Date(2026, 9, 20, 14, 0).getTime();
const minute = 60_000;

const sessions = [
  {
    sessionId: "t1",
    title: "Fix upload test",
    createdAt: MON,
    updatedAt: MON + 20 * minute,
    messages: [userMessage("u1", "the upload test is flaky", MON), assistantMessage([bash("pnpm test", "error", MON + 5 * minute, MON + 6 * minute), bash("pnpm test", "completed", MON + 10 * minute, MON + 12 * minute)])],
  },
  {
    sessionId: "t2",
    title: "Lint",
    createdAt: TUE,
    updatedAt: TUE + 10 * minute,
    messages: [userMessage("u2", "run lint", TUE), assistantMessage([bash("pnpm lint", "completed", TUE + 2 * minute, TUE + 3 * minute)])],
  },
  { sessionId: "t3", title: "Hidden", createdAt: TUE, updatedAt: TUE, messages: [userMessage("u3", "secret stuff", TUE)] },
  { sessionId: "t4", title: "Salary review", createdAt: TUE, updatedAt: TUE, messages: [userMessage("u4", "about my salary", TUE)] },
];

async function fixture(t: test.TestContext, replies: string[]) {
  const dataRoot = await mkdtemp(join(tmpdir(), "orvlet-insights-host-"));
  t.after(() => rm(dataRoot, { recursive: true, force: true }));
  const target = { workspacePath: join(dataRoot, "payments") };
  const memoryDir = projectMemoryDir(dataRoot, target);
  await mkdir(memoryDir, { recursive: true });
  await writeFile(
    join(memoryDir, ".memory-state.json"),
    JSON.stringify({ exclusions: [{ id: "a", kind: "task", taskId: "t3", createdAt: 1 }, { id: "b", kind: "phrase", phrase: "salary", createdAt: 1 }] }),
  );
  const agent = createFakeHistoryAgent(sessions, replies);
  const service = createInsightsService({ agent: agent as never, dataRoot: () => dataRoot, readSelection: async () => SELECTION, now: () => TUE + 60 * minute });
  return { dataRoot, target, agent, service };
}

test("Build reads the project's tasks and leaves out hidden and sensitive ones; no model is called", async (t) => {
  const { target, agent, service } = await fixture(t, []);
  const { report } = await service.buildReport(target);
  assert.equal(report.tasksAnalysed, 2);
  assert.equal(report.excluded.sensitive, 2, "one hidden task and one touching an excluded phrase");
  assert.deepEqual(report.commands.map((command) => [command.command, command.runs, command.failures]), [["pnpm test", 2, 1], ["pnpm lint", 1, 0]]);
  assert.equal(report.projects[0]!.project, "payments");
  assert.ok(!agent.calls.readSession.some((call) => call.sessionId === "t3"), "a hidden task is never read");
  assert.equal(agent.calls.generate.length, 0);
});

test("Generate sends only the aggregate, offers no tools, and drops contradicting claims", async (t) => {
  const reply = JSON.stringify({
    observations: [
      "pnpm test failed 1 of 2 runs.",
      "Thursday is your busiest day.",
      "You spent 45 minutes on payments.",
      "Most of your work happens around 9am.",
      "Monday is your busiest day.",
    ],
    suggestions: [{ kind: "instruction", text: "Run pnpm test before committing." }],
  });
  const { target, agent, service } = await fixture(t, [reply]);
  const built = await service.buildReport(target);
  const generated = await service.generate({ reportId: built.reportId });
  const request = agent.calls.generate[0]!;
  assert.equal(request.tools, undefined);
  assert.equal(request.querySource, "insights-report");
  assert.doesNotMatch(JSON.stringify(request.messages), /flaky|exit 1/u, "no transcript text or failure examples");
  assert.equal(generated.model, "local/qwen3-4b");
  assert.deepEqual(generated.observations, ["pnpm test failed 1 of 2 runs.", "Most of your work happens around 9am."]);
  assert.equal(generated.droppedClaims, 3);
  assert.equal(generated.suggestions.length, 1);
});

test("the grounding rules", async (t) => {
  const { target, service } = await fixture(t, []);
  const { report } = await service.buildReport(target);
  assert.equal(contradictionOf("pnpm lint ran 1 time.", report), null);
  assert.match(contradictionOf("pnpm lint ran 7 times.", report) ?? "", /7/u);
  assert.match(contradictionOf("You work at 3am.", report) ?? "", /hour 3/u);
  assert.match(contradictionOf("Sunday sessions are common.", report) ?? "", /sunday/u);
  assert.equal(contradictionOf("Tuesday has activity too.", report), null);
  assert.equal(contradictionOf("50% of pnpm test runs failed.", report), null);
  const grounded = groundInsightsObservations(report, { observations: ["Fine.", "Bad 99."], suggestions: [{ kind: "skill", text: "A skill for 12345 things" }] });
  assert.deepEqual(grounded, { observations: ["Fine."], suggestions: [], droppedClaims: 2 });
});

test("Save writes a self-contained page and never overwrites", async (t) => {
  const reply = JSON.stringify({ observations: ["pnpm test failed 1 of 2 runs."], suggestions: [] });
  const { dataRoot, target, service } = await fixture(t, [reply]);
  const built = await service.buildReport(target);
  const first = await service.save({ reportId: built.reportId });
  await service.generate({ reportId: built.reportId });
  const second = await service.save({ reportId: built.reportId });
  assert.notEqual(first.path, second.path);
  assert.ok(first.path.startsWith(join(dataRoot, "insights")));
  assert.doesNotMatch(await readFile(first.path, "utf8"), /Observations/u);
  const html = await readFile(second.path, "utf8");
  assert.match(html, /Observations/u);
  assert.match(html, /default-src 'none'/u);
  assert.doesNotMatch(html, /<script/u);
  await assert.rejects(() => service.generate({ reportId: "missing" }), /no longer available/u);
});
