// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/task-event-archive.test.ts
// Local task event archive (specs/local-task-event-archive.md): opt-in, selected kinds, keyed task
// references, duplicate and stale refusal, retention, disable without deletion, restart, export.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import test from "node:test";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";
import { parseEventKinds, runTaskEventsCommand } from "../src/task-events-command.ts";
import { createTaskEventRecorder } from "../src/task-events/task-event-recorder.ts";
import {
  appendTaskEventFacts,
  readTaskEventPreference,
  readTaskEvents,
  resolveTaskEventsDirectory,
  taskEventPaths,
  type TaskEventFact,
} from "../src/task-events/task-event-store.ts";

const SESSION = "session-2f1c-private-id";
const PROMPT = "Summarize /Users/alex/Documents/salary-2026.xlsx with key sk-proj-ZyXwVuTsRqPoNmLkJiHgFeDcBa9876543210";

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
  const directory = await mkdtemp(join(tmpdir(), "orvlet-task-events-"));
  const previousHome = process.env.HOME;
  process.env.HOME = directory;
  t.after(async () => {
    process.env.HOME = previousHome;
    await rm(directory, { recursive: true, force: true });
  });
  const env = { HOME: directory, ORVLET_STORAGE_DIR: join(directory, ".orvlet") };
  return { directory, env, paths: taskEventPaths(resolveTaskEventsDirectory(env)) };
}

function clock(start: string) {
  let now = Date.parse(start);
  return { now: () => new Date(now), advance: (ms: number) => (now += ms), ms: () => now };
}

async function run(env: NodeJS.ProcessEnv, cwd: string, now: () => Date, ...argv: string[]) {
  const stdout = capture();
  const stderr = capture();
  const stdin = Object.assign(new PassThrough(), { isTTY: false });
  const code = await runTaskEventsCommand({ argv, stdin, stdout: stdout.stream, stderr: stderr.stream, env, cwd, version: "9.9.9-test", now });
  return { code, out: stdout.text(), err: stderr.text() };
}

function fact(kind: TaskEventFact["kind"], at: number, turnId = "private-turn-id-1", extra: Partial<TaskEventFact> = {}): TaskEventFact {
  return { kind, at, sessionId: SESSION, turnId, turnNumber: 1, runner: "agent", mode: "build", taskType: "interactive", ...extra };
}

test("task-events is a light command and parses its kinds", () => {
  assert.equal(isLightCommandInvocation(["task-events", "status"]), true);
  assert.deepEqual(parseEventKinds("failed, started,failed"), ["started", "failed"]);
  assert.equal(parseEventKinds("started,uploaded"), null);
  assert.equal(parseEventKinds(" , "), null);
});

test("the archive is off by default and nothing is created while off", async (t) => {
  const { directory, env, paths } = await home(t);
  const time = clock("2026-10-10T12:00:00.000Z");
  const status = await run(env, directory, time.now, "status", "--json");
  assert.equal(status.code, 0);
  assert.equal(JSON.parse(status.out).enabled, false);
  assert.equal(JSON.parse(status.out).preference, "default");
  const result = await appendTaskEventFacts(paths, [fact("started", time.ms())], time.now);
  assert.equal(result.off, true);
  await assert.rejects(stat(paths.directory), { code: "ENOENT" });
  // `disable` without a preference creates nothing either.
  assert.equal((await run(env, directory, time.now, "disable")).code, 0);
  await assert.rejects(stat(paths.directory), { code: "ENOENT" });
});

test("lifecycle facts are archived once with observed time, outcome and keyed task references only", async (t) => {
  const { directory, env, paths } = await home(t);
  const time = clock("2026-10-10T12:00:00.000Z");
  assert.equal((await run(env, directory, time.now, "enable")).code, 0);
  time.advance(1_000);
  const startAt = time.ms();
  time.advance(4_000);
  const facts: TaskEventFact[] = [
    fact("started", startAt),
    fact("completed", time.ms(), "private-turn-id-1", {
      durationMs: 4_000,
      toolCallCount: 2,
      toolNames: ["Read", "Bash"],
      providerId: "orvlet",
      modelId: "orvlet/OsaurusAI--Naive-N0.5-Flash-JANGH2",
      reasoningLevel: "high",
    }),
    fact("started", time.ms(), "turn-2"),
    fact("failed", time.ms() + 10, "turn-2", { durationMs: 10, errorCategory: "provider_error", modelId: "/Users/alex/models/private.gguf" }),
    fact("started", time.ms(), "turn-3"),
    fact("cancelled", time.ms() + 20, "turn-3", { durationMs: 20 }),
  ];
  time.advance(100);
  const result = await appendTaskEventFacts(paths, facts, time.now);
  assert.deepEqual({ added: result.added, duplicate: result.refusedDuplicate, stale: result.refusedStale }, { added: 6, duplicate: 0, stale: 0 });
  const { events } = await readTaskEvents(paths);
  assert.deepEqual(events.map((event) => event.kind), ["started", "completed", "started", "failed", "started", "cancelled"]);
  assert.equal(events[0]!.at, new Date(startAt).toISOString());
  assert.equal(events[1]!.durationMs, 4_000);
  assert.deepEqual(events[1]!.toolNames, ["Read", "Bash"]);
  assert.equal(events[1]!.modelId, "orvlet/OsaurusAI--Naive-N0.5-Flash-JANGH2");
  assert.equal(events[3]!.errorCategory, "provider_error");
  assert.equal(events[3]!.modelId, undefined, "a model given by a private path is not archived");
  assert.match(events[0]!.task, /^task-[0-9a-f]{16}$/);
  assert.equal(events[0]!.task, events[5]!.task, "one task keeps one reference");
  assert.notEqual(events[0]!.turn, events[2]!.turn);
  const stored = await readFile(paths.archive, "utf8");
  for (const forbidden of [SESSION, "private-turn-id", "/Users/alex", "sk-proj", PROMPT]) assert.equal(stored.includes(forbidden), false, forbidden);
  assert.equal((await stat(paths.archive)).mode & 0o777, 0o600);
});

test("duplicate and stale facts are refused and counted", async (t) => {
  const { directory, env, paths } = await home(t);
  const time = clock("2026-10-10T12:00:00.000Z");
  const before = time.ms() - 60_000;
  await run(env, directory, time.now, "enable", "--retention-days", "7");
  time.advance(1_000);
  const start = time.ms();
  await appendTaskEventFacts(paths, [fact("started", start), fact("completed", start + 500)], time.now);
  time.advance(1_000);
  const second = await appendTaskEventFacts(
    paths,
    [
      fact("started", start), // the same start again
      fact("completed", start + 500), // the same outcome again
      fact("failed", start + 700), // a second outcome for a finished turn
      fact("started", before, "turn-old"), // observed before archiving was turned on
      fact("started", time.ms() + 10 * 60_000, "turn-future"), // stamped in the future
      fact("completed", start - 100), // an outcome before its start
    ],
    time.now,
  );
  assert.equal(second.added, 0);
  assert.equal(second.refusedDuplicate, 3);
  assert.equal(second.refusedStale, 3);
  assert.equal((await readTaskEvents(paths)).events.length, 2);
  const status = JSON.parse((await run(env, directory, time.now, "status", "--json")).out);
  assert.deepEqual(status.refused, { duplicate: 3, stale: 3, unselectedKind: 0 });
});

test("only the selected kinds are archived", async (t) => {
  const { directory, env, paths } = await home(t);
  const time = clock("2026-10-10T12:00:00.000Z");
  assert.equal((await run(env, directory, time.now, "enable", "--events", "failed,cancelled")).code, 0);
  time.advance(1_000);
  const result = await appendTaskEventFacts(paths, [fact("started", time.ms()), fact("failed", time.ms() + 5, "private-turn-id-1", { errorCategory: "tool_error" })], time.now);
  assert.equal(result.added, 1);
  assert.equal(result.refusedKind, 1);
  assert.deepEqual((await readTaskEvents(paths)).events.map((event) => event.kind), ["failed"]);
  assert.equal((await run(env, directory, time.now, "enable", "--events", "nothing")).code, 1);
});

test("retention removes expired and excess events while on; disable keeps everything and adds nothing", async (t) => {
  const { directory, env, paths } = await home(t);
  const time = clock("2026-10-01T00:00:00.000Z");
  await run(env, directory, time.now, "enable", "--retention-days", "2", "--max-events", "100");
  for (let index = 0; index < 120; index += 1) {
    time.advance(60_000);
    await appendTaskEventFacts(paths, [fact("started", time.ms(), `turn-${index}`)], time.now);
  }
  assert.equal((await readTaskEvents(paths)).events.length, 100, "the event limit keeps the newest");
  time.advance(3 * 24 * 60 * 60 * 1000);
  const disable = await run(env, directory, time.now, "disable");
  assert.equal(disable.code, 0);
  assert.match(disable.out, /100 archived events are kept/);
  // While off, nothing expires and nothing is added.
  const off = await appendTaskEventFacts(paths, [fact("started", time.ms(), "turn-late")], time.now);
  assert.equal(off.off, true);
  await run(env, directory, time.now, "status");
  assert.equal((await readTaskEvents(paths)).events.length, 100);
  // A new process (fresh read) still sees off and the same settings.
  const preference = await readTaskEventPreference(paths);
  assert.equal(preference.kind === "loaded" && preference.preference.enabled, false);
  assert.equal(preference.kind === "loaded" && preference.preference.retentionDays, 2);
  // Turning it back on applies the retention again: everything is older than 2 days.
  await run(env, directory, time.now, "enable");
  const status = JSON.parse((await run(env, directory, time.now, "status", "--json")).out);
  assert.equal(status.events, 0);
  assert.equal(status.removed.retention, 100);
  assert.equal(status.removed.limit, 20);
});

test("the recorder keeps nothing while off and stops at once after disable", async (t) => {
  const { directory, env, paths } = await home(t);
  const time = clock("2026-10-10T12:00:00.000Z");
  const timers: Array<() => void> = [];
  const recorder = createTaskEventRecorder({
    resolveDirectory: () => paths.directory,
    now: time.now,
    setTimer: (run) => timers.push(run),
    clearTimer: () => undefined,
  });
  recorder.record(fact("started", time.ms()));
  assert.equal(await recorder.flush().then((result) => result?.off), true);
  await assert.rejects(stat(paths.directory), { code: "ENOENT" });
  time.advance(2_000);
  await run(env, directory, time.now, "enable");
  time.advance(2_000);
  recorder.record(fact("started", time.ms(), "turn-a"));
  recorder.record(fact("completed", time.ms() + 1, "turn-a"));
  assert.equal((await recorder.flush())?.added, 2);
  recorder.record(fact("started", time.ms() + 2, "turn-b"));
  await run(env, directory, time.now, "disable");
  assert.equal((await recorder.flush())?.off, true);
  assert.equal((await readTaskEvents(paths)).events.length, 2);
  recorder.dispose();
});

test("export writes a redacted JSON file of the selected path, refuses overwrite, and clear needs consent", async (t) => {
  const { directory, env, paths } = await home(t);
  const time = clock("2026-10-10T12:00:00.000Z");
  await run(env, directory, time.now, "enable");
  time.advance(1_000);
  await appendTaskEventFacts(paths, [fact("started", time.ms()), fact("failed", time.ms() + 3, "private-turn-id-1", { errorCategory: "provider_error" })], time.now);
  // An edited archive line with extra fields is never exported.
  const original = await readFile(paths.archive, "utf8");
  await writeFile(paths.archive, `${original}${JSON.stringify({ v: 1, prompt: PROMPT })}\n`);
  const target = join(directory, "events.json");
  const exported = await run(env, directory, time.now, "export", "--output", "events.json");
  assert.equal(exported.code, 0, exported.err);
  const document = JSON.parse(await readFile(target, "utf8"));
  assert.equal(document.format, "orvlet-task-events");
  assert.equal(document.events.length, 2);
  assert.equal(document.archive.skippedLines, 1);
  const text = JSON.stringify(document);
  for (const forbidden of [SESSION, "private-turn-id", "/Users/alex", "sk-proj", "referenceKey"]) assert.equal(text.includes(forbidden), false, forbidden);
  assert.equal((await stat(target)).mode & 0o777, 0o600);
  assert.equal((await run(env, directory, time.now, "export", "--output", "events.json")).code, 1);
  assert.equal((await run(env, directory, time.now, "export", "--output", "events.json", "--force")).code, 0);
  assert.equal((await run(env, directory, time.now, "export", "--output", "missing/events.json")).code, 1);
  assert.equal((await run(env, directory, time.now, "clear")).code, 1);
  assert.equal((await readTaskEvents(paths)).events.length, 2);
  assert.equal((await run(env, directory, time.now, "clear", "--yes")).code, 0);
  assert.equal((await readTaskEvents(paths)).events.length, 0);
  const preference = await readTaskEventPreference(paths);
  assert.equal(preference.kind === "loaded" && preference.preference.enabled, true, "clear keeps the preference");
});
