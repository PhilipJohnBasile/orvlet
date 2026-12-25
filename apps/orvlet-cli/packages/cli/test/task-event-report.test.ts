// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/task-event-report.test.ts
// Opt-in workflow and outcome analysis (specs/local-task-event-archive.md "Outcome report", row 1510):
// classification from labels only, denominators, Wilson/Newcombe intervals, adverse outcomes,
// corrections and deletion, labelled estimates, and nothing without the opt-in archive.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { runTaskEventsCommand } from "../src/task-events-command.ts";
import {
  buildOutcomeReport,
  differenceInterval,
  inferEffort,
  inferWorkflow,
  taskOutcomes,
  wilsonInterval,
} from "../src/task-events/task-event-report.ts";
import {
  appendTaskEventFacts,
  readTaskEvents,
  resolveTaskEventsDirectory,
  taskEventPaths,
  type TaskEventFact,
} from "../src/task-events/task-event-store.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

async function home(t: test.TestContext) {
  const directory = await mkdtemp(join(tmpdir(), "orvlet-task-report-"));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(async () => {
    process.env.HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  });
  const env = { HOME: directory, ORVLET_STORAGE_DIR: join(directory, ".orvlet") };
  return { directory, env, paths: taskEventPaths(resolveTaskEventsDirectory(env)) };
}

async function run(env: NodeJS.ProcessEnv, cwd: string, now: () => Date, ...argv: string[]) {
  const stdout = capture();
  const stderr = capture();
  const stdin = Object.assign(new PassThrough(), { isTTY: false });
  const code = await runTaskEventsCommand({ argv, stdin, stdout: stdout.stream, stderr: stderr.stream, env, cwd, version: "9.9.9-test", now });
  return { code, out: stdout.text(), err: stderr.text() };
}

test("workflow and effort are inferred from archived labels only", () => {
  assert.equal(inferWorkflow({ runner: "external" }), "external-agent");
  assert.equal(inferWorkflow({ runner: "agent", toolNames: ["Read", "Edit"] }), "code-change");
  assert.equal(inferWorkflow({ runner: "agent", toolNames: ["WebFetch"] }), "research");
  assert.equal(inferWorkflow({ runner: "agent", toolNames: ["Bash"] }), "command");
  assert.equal(inferWorkflow({ runner: "agent", toolNames: ["Grep"] }), "review");
  assert.equal(inferWorkflow({ runner: "agent" }), "conversation");
  assert.equal(inferEffort({ reasoningLevel: "high" }), "heavy");
  assert.equal(inferEffort({ toolCallCount: 6 }), "moderate");
  assert.equal(inferEffort({ durationMs: 30_000 }), "light");
});

test("intervals: Wilson for a rate, Newcombe for a change", () => {
  const interval = wilsonInterval(8, 10)!;
  assert.ok(Math.abs(interval.low - 0.4902) < 0.001 && Math.abs(interval.high - 0.9433) < 0.001, JSON.stringify(interval));
  assert.equal(wilsonInterval(0, 0), null);
  const current = { completionRate: 0.8, completionInterval: wilsonInterval(8, 10) } as Parameters<typeof differenceInterval>[0];
  const baseline = { completionRate: 0.5, completionInterval: wilsonInterval(5, 10) } as Parameters<typeof differenceInterval>[1];
  const change = differenceInterval(current, baseline)!;
  assert.ok(Math.abs(change.value - 0.3) < 1e-9);
  assert.ok(change.low < 0 && change.high > 0.5, "a 10-vs-10 change of 30 points is not significant");
});

const DAY = 24 * 60 * 60 * 1000;

function syntheticFacts(base: number): TaskEventFact[] {
  const facts: TaskEventFact[] = [];
  let index = 0;
  const add = (day: number, kind: "completed" | "failed" | "cancelled", tools: string[], durationMs: number, extra: Partial<TaskEventFact> = {}) => {
    const turnId = `turn-${index++}`;
    const at = base + day * DAY + index * 1000;
    facts.push({ kind: "started", at, sessionId: `sess-${turnId}`, turnId, turnNumber: 1, runner: "agent" });
    facts.push({ kind, at: at + durationMs, sessionId: `sess-${turnId}`, turnId, turnNumber: 1, runner: "agent", durationMs, toolNames: tools, toolCallCount: tools.length, ...extra });
  };
  // Baseline week (days 0–6): 4 code changes (2 completed, 2 failed), 2 research completed.
  add(1, "completed", ["Edit"], 120_000);
  add(2, "completed", ["Edit"], 100_000);
  add(3, "failed", ["Edit"], 50_000, { errorCategory: "provider_error" });
  add(4, "failed", ["Edit", "Bash"], 60_000, { errorCategory: "tool_error" });
  add(5, "completed", ["WebFetch"], 40_000);
  add(6, "completed", ["WebFetch"], 30_000);
  // Current week (days 7–13): 4 code changes (3 completed, 1 cancelled), 1 research failed, 1 conversation.
  add(8, "completed", ["Edit"], 90_000);
  add(9, "completed", ["Edit"], 80_000);
  add(10, "completed", ["Edit"], 70_000);
  add(11, "cancelled", ["Edit"], 10_000);
  add(12, "failed", ["WebFetch"], 20_000, { errorCategory: "network_error" });
  add(12, "completed", [], 5_000);
  return facts;
}

test("a synthetic report compares a period with an explicit baseline, with denominators, provenance and adverse outcomes", async (t) => {
  const { directory, env, paths } = await home(t);
  const base = Date.parse("2026-09-01T00:00:00.000Z");
  let now = base - 1000;
  const clock = () => new Date(now);
  // Nothing exists without the opt-in: the report has no tasks and nothing is created.
  const empty = JSON.parse((await run(env, directory, clock, "report", "--json", "--from", "2026-09-08T00:00:00Z", "--to", "2026-09-15T00:00:00Z")).out);
  assert.equal(empty.totals.current.tasks, 0);
  await assert.rejects(stat(paths.directory), { code: "ENOENT" });
  await run(env, directory, clock, "enable", "--retention-days", "60");
  now = base + 14 * DAY;
  const appended = await appendTaskEventFacts(paths, syntheticFacts(base), clock);
  assert.equal(appended.added, 24);

  const result = await run(env, directory, clock, "report", "--json", "--from", "2026-09-08T00:00:00Z", "--to", "2026-09-15T00:00:00Z", "--baseline", "previous");
  assert.equal(result.code, 0, result.err);
  const report = JSON.parse(result.out);
  assert.equal(report.baseline.from, "2026-09-01T00:00:00.000Z");
  assert.equal(report.totals.current.tasks, 6);
  assert.equal(report.totals.baseline.tasks, 6);
  const code = report.groups.find((group: { key: string }) => group.key === "code-change");
  assert.deepEqual([code.current.tasks, code.current.completed, code.current.cancelled, code.current.adverse], [4, 3, 1, 1]);
  assert.deepEqual([code.baseline.tasks, code.baseline.completed, code.baseline.failed], [4, 2, 2]);
  assert.ok(Math.abs(code.completionRateChange.value - 0.25) < 1e-9);
  assert.ok(code.completionRateChange.low < 0, "the uncertainty is reported, not hidden");
  assert.match(code.note, /not reliable/);
  assert.equal(code.current.eventIds.length, 4, "every figure lists the events it came from");
  assert.equal(code.current.medianDurationMs, 75_000);
  assert.equal(code.medianDurationChangeMs, 75_000 - 80_000);
  assert.deepEqual(report.groups.find((group: { key: string }) => group.key === "research").current.errorCategories, { network_error: 1 });
  assert.ok(report.groups.every((group: { estimatedMinutesSaved?: unknown }) => group.estimatedMinutesSaved === undefined), "no time saved without a manual baseline");
  assert.ok(report.method.some((line: string) => /No prompt, response or file content is read/.test(line)));

  // A manual baseline produces a labelled estimate only.
  const estimate = JSON.parse((await run(env, directory, clock, "report", "--json", "--from", "2026-09-08T00:00:00Z", "--to", "2026-09-15T00:00:00Z", "--manual-minutes", "30")).out);
  const estimated = estimate.groups.find((group: { key: string }) => group.key === "code-change").estimatedMinutesSaved;
  assert.match(estimated.label, /^Estimate: .*this is not a measurement\.$/);

  // Correct one outcome and one workflow; the archive is unchanged, the report follows.
  const events = (await readTaskEvents(paths)).events;
  const cancelled = events.find((event) => event.kind === "cancelled")!;
  const conversation = events.find((event) => event.kind === "completed" && !event.toolNames)!;
  assert.equal((await run(env, directory, clock, "correct", cancelled.id, "--outcome", "completed")).code, 0);
  assert.equal((await run(env, directory, clock, "correct", conversation.id, "--workflow", "research")).code, 0);
  assert.equal((await run(env, directory, clock, "correct", events[0]!.id, "--outcome", "failed")).code, 1, "a start cannot be corrected");
  assert.equal((await run(env, directory, clock, "correct", "0".repeat(32), "--outcome", "failed")).code, 1);
  assert.equal((await readTaskEvents(paths)).events.find((event) => event.id === cancelled.id)!.kind, "cancelled");
  const corrected = JSON.parse((await run(env, directory, clock, "report", "--json", "--from", "2026-09-08T00:00:00Z", "--to", "2026-09-15T00:00:00Z")).out);
  const codeAfter = corrected.groups.find((group: { key: string }) => group.key === "code-change").current;
  assert.deepEqual([codeAfter.completed, codeAfter.cancelled, codeAfter.corrected], [4, 0, 1]);
  assert.equal(corrected.groups.find((group: { key: string }) => group.key === "research").current.tasks, 2);
  assert.equal(corrected.groups.some((group: { key: string }) => group.key === "conversation"), false);

  // Delete a task: its events and correction leave every view and the export.
  assert.equal((await run(env, directory, clock, "delete", cancelled.task)).code, 0);
  assert.equal((await run(env, directory, clock, "delete", cancelled.task)).code, 1);
  const afterDelete = JSON.parse((await run(env, directory, clock, "report", "--json", "--from", "2026-09-08T00:00:00Z", "--to", "2026-09-15T00:00:00Z")).out);
  assert.equal(afterDelete.totals.current.tasks, 5);
  assert.equal(afterDelete.totals.current.eventIds.includes(cancelled.id), false);
  const exported = await run(env, directory, clock, "export", "--output", "archive.json");
  assert.equal(exported.code, 0, exported.err);
  const archive = JSON.parse(await readFile(join(directory, "archive.json"), "utf8"));
  assert.equal(archive.events.some((event: { task: string }) => event.task === cancelled.task), false);
  assert.deepEqual(archive.corrections.map((value: { eventId: string }) => value.eventId), [conversation.id]);

  // The report can be written to a chosen file (mode 0600); text output names its method.
  const written = await run(env, directory, clock, "report", "--from", "2026-09-08", "--to", "2026-09-15", "--baseline", "2026-09-01..2026-09-08", "--output", "report.json");
  assert.equal(written.code, 0, written.err);
  assert.equal((await stat(join(directory, "report.json"))).mode & 0o777, 0o600);
  const text = await run(env, directory, clock, "report", "--from", "2026-09-08T00:00:00Z", "--to", "2026-09-15T00:00:00Z", "--baseline", "previous", "--group-by", "effort");
  assert.match(text.out, /Task outcomes .* compared with .*, by effort\./);
  assert.match(text.out, /Wilson/);
  assert.equal((await run(env, directory, clock, "report", "--group-by", "sentiment")).code, 1);
  assert.equal((await run(env, directory, clock, "report", "--baseline", "yesterday")).code, 1);
});

test("taskOutcomes applies the latest correction per event", () => {
  const events = [
    { v: 1 as const, id: "a".repeat(32), kind: "failed" as const, at: "2026-09-02T00:00:00.000Z", recordedAt: "2026-09-02T00:00:00.000Z", task: `task-${"1".repeat(16)}`, turn: `turn-${"1".repeat(16)}`, turnNumber: 1, runner: "agent" as const },
  ];
  const outcomes = taskOutcomes(events, [
    { eventId: "a".repeat(32), outcome: "completed", at: "2026-09-03T00:00:00.000Z" },
    { eventId: "a".repeat(32), workflow: "command", at: "2026-09-04T00:00:00.000Z" },
  ]);
  assert.equal(outcomes[0]!.outcome, "completed");
  assert.equal(outcomes[0]!.archivedOutcome, "failed");
  assert.equal(outcomes[0]!.workflow, "command");
  const report = buildOutcomeReport({ outcomes, period: { from: Date.parse("2026-09-01T00:00:00Z"), to: Date.parse("2026-09-05T00:00:00Z") }, groupBy: "none" });
  assert.equal(report.totals.current.corrected, 1);
});
