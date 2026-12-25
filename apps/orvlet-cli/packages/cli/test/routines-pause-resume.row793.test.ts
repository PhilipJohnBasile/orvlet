// specs/remote-scheduled-routines.md, "Pause and resume": resuming a paused routine (and changing a
// routine's schedule) records a baseline, so occurrences that fell while it was paused, or that the
// new expression has already passed, are never run as a catch-up.
import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test from "node:test";
import { withEnabled } from "../src/environments/routines-command.ts";
import { createRunnerRoutineAutomationPort } from "../src/environments/routines-automation-port.v153-row1368.ts";
import { runTick } from "../src/environments/routines-runs.ts";
import { readRoutines, routinePaths, writeRoutines, type Routine } from "../src/environments/routines-store.ts";

function routine(overrides: Partial<Routine> = {}): Routine {
  return {
    id: "rt-0123456789ab",
    name: "Nightly",
    cron: "0 3 * * *",
    prompt: "Report",
    cwd: "/tmp/project",
    mode: "build",
    timeoutMinutes: 60,
    env: {},
    enabled: true,
    createdAt: "2026-01-01T00:00:00.000Z",
    ...overrides,
  };
}

test("resuming a paused routine records the resume time as its baseline; other changes keep it", () => {
  const resumedAt = new Date("2026-03-10T12:00:00.000Z");
  const paused = routine({ enabled: false, lastScheduledFor: "2026-03-05T03:00:00.000Z" });
  assert.deepEqual(withEnabled(paused, true, resumedAt), { ...paused, enabled: true, lastScheduledFor: resumedAt.toISOString() });
  const active = routine({ lastScheduledFor: "2026-03-09T03:00:00.000Z" });
  assert.equal(withEnabled(active, true, resumedAt), active, "enabling an enabled routine changes nothing");
  assert.deepEqual(withEnabled(active, false, resumedAt), { ...active, enabled: false }, "pausing keeps the last scheduled occurrence");
});

test("a tick after resuming does not run the occurrences missed while paused", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row793-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const paths = routinePaths({ HOME: home });
  await mkdir(paths.root, { recursive: true });
  // Paused since 2026-03-05; three 03:00 occurrences passed while it was paused.
  const paused = routine({ enabled: false, lastScheduledFor: "2026-03-05T03:00:00.000Z" });
  const resumedAt = new Date(2026, 2, 9, 12, 0, 0);
  await writeRoutines(paths, [withEnabled(paused, true, resumedAt)]);
  const stdout = new PassThrough();
  let printed = "";
  stdout.on("data", (chunk: Buffer) => (printed += chunk.toString("utf8")));
  const context = { stdout, stderr: new PassThrough(), env: { HOME: home } };
  // Later the same day: nothing is due (the 03:00 occurrences before the resume are never run).
  assert.equal(await runTick(context, paths, new Date(2026, 2, 9, 18, 0, 0)), 0);
  assert.doesNotMatch(printed, /started|skipped/u);
  const [stored] = await readRoutines(paths);
  assert.equal(stored?.lastScheduledFor, resumedAt.toISOString(), "an idle tick leaves the baseline in place");
});

test("changing a routine's schedule starts it from now; a title-only change keeps its last occurrence", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row793-port-"));
  t.after(() => rm(home, { recursive: true, force: true }));
  const workspace = join(home, "project");
  await mkdir(workspace);
  const env = { HOME: home };
  const paths = routinePaths(env);
  const port = createRunnerRoutineAutomationPort({ cwd: workspace, env });
  const created = await port.create({ cron: "0 3 * * *", prompt: "Report", title: "Nightly", recurring: true }, { mode: "build" });
  const [first] = await readRoutines(paths);
  await writeRoutines(paths, [{ ...first!, lastScheduledFor: "2026-03-01T03:00:00.000Z" }]);

  await port.update({ id: created.automationId, title: "Nightly report" });
  assert.equal((await readRoutines(paths))[0]?.lastScheduledFor, "2026-03-01T03:00:00.000Z");

  const before = Date.now();
  await port.update({ id: created.automationId, title: "Nightly report", cron: "0 9 * * *" });
  const [changed] = await readRoutines(paths);
  assert.equal(changed?.cron, "0 9 * * *");
  const baseline = Date.parse(String(changed?.lastScheduledFor));
  assert.ok(baseline >= before && baseline <= Date.now(), `baseline ${changed?.lastScheduledFor} is the change time`);
});
