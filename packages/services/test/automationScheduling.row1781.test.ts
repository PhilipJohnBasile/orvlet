// Run with: pnpm exec tsx --test packages/services/test/automationScheduling.row1781.test.ts
// Scheduled task details (ledger rows 1781, 1905, 1908, 1911; specs/scheduled-tasks.md): migration 0020,
// RFC 5545 recurrence rules driving next runs, a manual-only task, more projects with a result per
// project, skipped runs with a reason, Mark all as read and archive-all of the run history, and the
// task's prompt kept as an editable SKILL.md. Real SQLite (tasks-index.sqlite in a temp folder).
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import {
  AUTOMATION_CONCURRENCY_LIMIT_REASON,
  AUTOMATION_MAX_CONCURRENT_RUNS,
  AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON,
  automationProjects,
  formatRRuleLocalTime,
  isFinishedAutomationRun,
  isUnreadAutomationRun,
  previewRRuleRuns,
} from "@orvlet/shared";
import { computeAutomationNextRunAt } from "../src/session/automationCron.js";
import { decideOverlapSkip } from "../src/session/automationOverlap.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import { automationSkillPath, readAutomationSkillPrompt, resolveAutomationRunPrompt } from "../src/session/automationSkillFile.js";

async function withService(run: (ctx: { service: AutomationService; repo: AutomationRepo; dir: string; skillRoot: string }) => Promise<void>) {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-automation-scheduling-")));
  const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
  const skillRoot = join(dir, "scheduled-tasks");
  const service = new AutomationService(repo, skillRoot);
  try {
    await run({ service, repo, dir, skillRoot });
  } finally {
    repo.close();
    await rm(dir, { recursive: true, force: true });
  }
}

const base = (dir: string) => ({ title: "Task", cronExpr: "0 9 * * *", prompt: "Do the thing", workspacePath: dir, recurring: true });

test("migration 0020 adds the columns and the per-project result table", async () => {
  await withService(async ({ service, repo, dir }) => {
    await service.create(base(dir));
    repo.close();
    const db = new DatabaseSync(join(dir, "tasks-index.sqlite"));
    try {
      assert.ok(db.prepare("SELECT id FROM tasks_schema_migration").all().some((row) => row.id === "0020_automation_rrule_projects_run_state"));
      const automationColumns = db.prepare("PRAGMA table_info(automations)").all().map((row) => row.name);
      for (const column of ["rrule", "extra_projects", "manual_only"]) assert.ok(automationColumns.includes(column), column);
      const runColumns = db.prepare("PRAGMA table_info(automation_runs)").all().map((row) => row.name);
      for (const column of ["skip_kind", "read_at", "archived_at"]) assert.ok(runColumns.includes(column), column);
      assert.ok(db.prepare("PRAGMA table_info(automation_run_projects)").all().length > 0);
    } finally {
      db.close();
    }
  });
});

test("row 1905: a recurrence rule stores normalized, drives next runs and can be edited or left", async () => {
  await withService(async ({ service, repo, dir }) => {
    const before = Date.now();
    const created = await service.create({ ...base(dir), cronExpr: "", rrule: "FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=7;BYMINUTE=30" });
    assert.equal(created.cronExpr, "");
    assert.match(created.rrule ?? "", /^DTSTART:\d{8}T\d{6}\nRRULE:FREQ=WEEKLY;BYDAY=MO,WE;BYHOUR=7;BYMINUTE=30$/u);
    // The stored next run, the scheduler's computation and the editor's preview are the same times.
    const preview = previewRRuleRuns(created.rrule!, before, 4);
    assert.equal(created.nextRunAt, preview[0]);
    assert.equal(computeAutomationNextRunAt(created, created.nextRunAt!), preview[1]);
    for (const time of preview) {
      const date = new Date(time);
      assert.ok([1, 3].includes(date.getDay()), "Monday or Wednesday");
      assert.equal(`${date.getHours()}:${date.getMinutes()}`, "7:30");
    }
    // Editing the rule recomputes the next run from the new rule.
    const edited = await service.update(created.automationId, { rrule: "FREQ=DAILY;BYHOUR=18;BYMINUTE=0" });
    assert.equal(edited?.nextRunAt, previewRRuleRuns(edited!.rrule!, Date.now() - 5_000, 1)[0]);
    assert.equal(new Date(edited!.nextRunAt!).getHours(), 18);
    // A rule that cannot be stored says why and changes nothing.
    await assert.rejects(service.update(created.automationId, { rrule: "FREQ=SECONDLY" }), /SECONDLY is not supported/u);
    await assert.rejects(service.create({ ...base(dir), cronExpr: "", rrule: "FREQ=YEARLY;BYMONTH=2;BYMONTHDAY=30" }), /no upcoming run/u);
    assert.equal((await repo.get(created.automationId))?.rrule, edited?.rrule);
    // Leaving the rule needs a schedule to go back to, then the cron drives the next run again.
    await assert.rejects(service.update(created.automationId, { rrule: null }), /Choose a repeat setting or cron/u);
    const back = await service.update(created.automationId, { rrule: null, cronExpr: "0 6 * * *" });
    assert.equal(back?.rrule, undefined);
    assert.equal(back?.cronExpr, "0 6 * * *");
    assert.equal(new Date(back!.nextRunAt!).getHours(), 6);
    // The next run follows the rule through the repository's own due selection too.
    const rule = await service.create({ ...base(dir), title: "Due", cronExpr: "", rrule: `DTSTART:${formatRRuleLocalTime(Date.now() - 120_000)}\nRRULE:FREQ=MINUTELY;INTERVAL=1` });
    assert.ok(rule.nextRunAt! > Date.now() - 1_000);
  });
});

test("row 1905: a rule whose COUNT is used up ends the task when its last run is dispatched", async () => {
  await withService(async ({ service, repo, dir }) => {
    const start = Date.now() + 60_000;
    const created = await service.create({ ...base(dir), cronExpr: "", rrule: `DTSTART:${formatRRuleLocalTime(start)}\nRRULE:FREQ=DAILY;COUNT=1` });
    assert.equal(created.nextRunAt, Math.floor(start / 1000) * 1000);
    assert.equal(computeAutomationNextRunAt(created, created.nextRunAt!), null);
    await repo.markDispatched(created.automationId, { dispatchedAt: created.nextRunAt!, nextRunAt: null });
    const done = await repo.get(created.automationId);
    assert.equal(done?.lifecycleStatus, "completed");
    assert.equal(done?.enabled, false);
  });
});

test("row 1781: a manual-only task has no schedule and runs only from Run now", async () => {
  await withService(async ({ service, repo, dir }) => {
    const created = await service.create({ ...base(dir), cronExpr: "", manualOnly: true });
    assert.equal(created.manualOnly, true);
    assert.equal(created.nextRunAt, undefined);
    assert.equal(computeAutomationNextRunAt(created), null);
    assert.deepEqual(await repo.claimDue(Date.now() + 10 * 365 * 86_400_000), [], "never due");
    const claimed = await service.runNow(created.automationId);
    assert.ok(claimed, "Run now works");
    assert.equal(claimed?.run.trigger, "manual");
    // Giving it a schedule again.
    const scheduled = await service.update(created.automationId, { manualOnly: false, cronExpr: "30 8 * * *" });
    assert.equal(scheduled?.manualOnly, undefined);
    assert.equal(new Date(scheduled!.nextRunAt!).getMinutes(), 30);
  });
});

test("row 1781: a scheduled task becomes manual-only and back; a conflicting request is refused", async () => {
  await withService(async ({ service, dir }) => {
    const scheduled = await service.create(base(dir));
    assert.ok(scheduled.nextRunAt);
    await assert.rejects(service.update(scheduled.automationId, { manualOnly: true, rrule: "FREQ=DAILY" }), /either manual or a recurrence rule/u);
    const manual = await service.update(scheduled.automationId, { manualOnly: true });
    assert.equal(manual?.manualOnly, true);
    assert.equal(manual?.nextRunAt, undefined);
    assert.equal(manual?.cronExpr, "");
    await assert.rejects(service.update(scheduled.automationId, { manualOnly: false }), /Choose a schedule/u);
  });
});

test("row 1908: a task keeps several projects, validates them and records one result per project", async () => {
  await withService(async ({ service, repo, dir }) => {
    const second = join(dir, "second");
    const third = join(dir, "third");
    await mkdir(second);
    await mkdir(third);
    const created = await service.create({ ...base(dir), extraProjects: [{ workspacePath: second }, { workspacePath: third }, { workspacePath: second }] });
    assert.deepEqual(automationProjects(created).map((p) => p.workspacePath), [dir, second, third], "own workspace first, duplicates dropped");
    assert.deepEqual((await service.get(created.automationId))?.extraProjects?.length, 3, "stored as given; the duplicate is ignored when projects are listed");
    // Same path with a remote identity is a different project.
    const remote = await service.update(created.automationId, { extraProjects: [{ workspacePath: second, workspaceIdentity: "ssh:alpha:/home/me/second" }] });
    assert.deepEqual(automationProjects(remote!).map((p) => p.workspaceIdentity ?? p.workspacePath), [dir, "ssh:alpha:/home/me/second"]);
    await service.update(created.automationId, { extraProjects: null });
    assert.equal((await service.get(created.automationId))?.extraProjects, undefined);
    // Refusals.
    await assert.rejects(service.create({ ...base(dir), extraProjects: [{ workspacePath: "relative/path" }] }), /absolute path/u);
    await assert.rejects(service.create({ ...base(dir), targetTaskId: "task-1", extraProjects: [{ workspacePath: second }] }), /bound to an existing task/u);
    await assert.rejects(
      service.create({ ...base(dir), extraProjects: Array.from({ length: 8 }, (_, i) => ({ workspacePath: join(dir, `p${i}`) })) }),
      /at most 8 projects/u,
    );
    // One run, one result row per project, shown in the run history.
    const runId = `${created.automationId}:${Date.now()}`;
    await repo.upsertRunClaimed({ runId, automationId: created.automationId, workspaceKey: created.workspaceKey, scheduledAt: Date.now(), trigger: "schedule" });
    await repo.markRunDispatch({ runId, dispatchStatus: "dispatched", sessionId: "task-a" });
    await repo.setRunProjectResult({ runId, project: { workspacePath: dir }, sessionId: "task-a", outcome: "running" });
    await repo.setRunProjectResult({ runId, project: { workspacePath: second }, sessionId: "task-b", outcome: "running" });
    await repo.setRunProjectResult({ runId, project: { workspacePath: third }, outcome: "failed_to_dispatch", error: "The remote host is not connected." });
    await repo.setRunProjectResult({ runId, project: { workspacePath: dir }, outcome: "succeeded" });
    await repo.setRunProjectResult({ runId, project: { workspacePath: second }, outcome: "failed", error: "Tests failed" });
    // A late "running" never undoes a finished project.
    await repo.setRunProjectResult({ runId, project: { workspacePath: dir }, outcome: "running" });
    const [run] = await service.listRuns(created.automationId);
    assert.equal(run?.projects?.length, 3);
    const byPath = new Map(run!.projects!.map((p) => [p.workspacePath, p]));
    assert.equal(byPath.get(dir)?.outcome, "succeeded");
    assert.equal(byPath.get(dir)?.sessionId, "task-a");
    assert.equal(byPath.get(second)?.outcome, "failed");
    assert.equal(byPath.get(second)?.error, "Tests failed");
    assert.equal(byPath.get(third)?.outcome, "failed_to_dispatch");
    assert.equal(byPath.get(third)?.error, "The remote host is not connected.");
    await service.deleteRun(runId);
    assert.deepEqual(await service.listRuns(created.automationId), []);
    assert.equal(await repo.countGoingRuns(), 0);
  });
});

test("row 1911: Mark all as read and archive-all act on finished runs only, in one call", async () => {
  await withService(async ({ service, repo, dir }) => {
    const a = await service.create(base(dir));
    const ws = a.workspaceKey;
    const make = async (id: string, state: "succeeded" | "failed" | "running" | "skipped" | "failed_to_dispatch") => {
      const runId = `${a.automationId}:${id}`;
      const scheduledAt = Number(id);
      if (state === "skipped") {
        await repo.recordSkippedRun({ runId, automationId: a.automationId, workspaceKey: ws, scheduledAt, trigger: "schedule", reason: "Missed", skipKind: "asleep" });
        return runId;
      }
      await repo.upsertRunClaimed({ runId, automationId: a.automationId, workspaceKey: ws, scheduledAt, trigger: "schedule" });
      await repo.markRunDispatch({ runId, dispatchStatus: state === "failed_to_dispatch" ? "failed_to_dispatch" : "dispatched", ...(state === "failed_to_dispatch" ? { error: "boom" } : { sessionId: `s${id}` }) });
      if (state === "succeeded" || state === "failed" || state === "running") await repo.markRunOutcome(runId, state);
      return runId;
    };
    const ids = {
      ok: await make("1000", "succeeded"),
      bad: await make("2000", "failed"),
      going: await make("3000", "running"),
      skipped: await make("4000", "skipped"),
      noDispatch: await make("5000", "failed_to_dispatch"),
    };
    let runs = await service.listRuns(a.automationId);
    assert.equal(runs.filter(isUnreadAutomationRun).length, 4, "the running one is not unread");
    assert.equal(isFinishedAutomationRun(runs.find((r) => r.runId === ids.going)!), false);

    assert.equal(await service.markRunsRead(a.automationId), 4);
    runs = await service.listRuns(a.automationId);
    assert.equal(runs.filter(isUnreadAutomationRun).length, 0);
    assert.equal(runs.find((r) => r.runId === ids.going)?.readAt, undefined, "a run that is going stays as it is");
    assert.equal(await service.markRunsRead(a.automationId), 0, "nothing left to mark");

    assert.equal(await service.archiveEligibleRuns(a.automationId), 4, "the running run is not eligible");
    runs = await service.listRuns(a.automationId);
    assert.deepEqual(runs.filter((r) => r.archivedAt !== undefined).map((r) => r.runId).sort(), [ids.ok, ids.bad, ids.skipped, ids.noDispatch].sort());
    assert.equal(runs.find((r) => r.runId === ids.going)?.archivedAt, undefined);
    // Archiving marks read too, and the going run can be archived once it ends.
    assert.ok(runs.filter((r) => r.archivedAt !== undefined).every((r) => r.readAt !== undefined));
    await repo.markRunOutcome(ids.going, "succeeded");
    assert.equal(await service.archiveEligibleRuns(a.automationId), 1);
    assert.equal(await service.unarchiveRuns(a.automationId), 5);
    runs = await service.listRuns(a.automationId);
    assert.ok(runs.every((r) => r.archivedAt === undefined));
    // Another task's runs are never touched.
    const other = await service.create({ ...base(dir), title: "Other" });
    const otherRun = `${other.automationId}:9000`;
    await repo.recordSkippedRun({ runId: otherRun, automationId: other.automationId, workspaceKey: other.workspaceKey, scheduledAt: 9000, trigger: "schedule", reason: "Missed" });
    await service.archiveEligibleRuns(a.automationId);
    assert.equal((await service.listRuns(other.automationId))[0]?.archivedAt, undefined);
    // A run for another workspace's scope is refused.
    assert.equal(await service.markRunsRead(other.automationId, { workspacePath: join(dir, "elsewhere") }), 0);
  });
});

test("row 1781: skipped runs keep their reason and kind; the overlap rules choose them", async () => {
  await withService(async ({ service, repo, dir }) => {
    const a = await service.create(base(dir));
    for (const [id, kind, reason] of [
      [1, "previous-run-going", AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON],
      [2, "concurrency-limit", AUTOMATION_CONCURRENCY_LIMIT_REASON],
    ] as const) {
      await repo.skipAndReschedule({ automationId: a.automationId, runId: `${a.automationId}:${id}`, workspaceKey: a.workspaceKey, scheduledAt: id, reason, skipKind: kind, nextRunAt: Date.now() + 60_000 });
    }
    const runs = await service.listRuns(a.automationId);
    assert.deepEqual(runs.map((r) => [r.dispatchStatus, r.skipKind, r.error]).sort(), [
      ["skipped", "concurrency-limit", AUTOMATION_CONCURRENCY_LIMIT_REASON],
      ["skipped", "previous-run-going", AUTOMATION_PREVIOUS_RUN_STILL_GOING_REASON],
    ]);
    assert.equal(decideOverlapSkip({ recurring: true }, { forAutomation: 0, total: 0 }), null);
    assert.equal(decideOverlapSkip({ recurring: true }, { forAutomation: 1, total: 1 })?.kind, "previous-run-going");
    assert.equal(decideOverlapSkip({ recurring: true }, { forAutomation: 0, total: AUTOMATION_MAX_CONCURRENT_RUNS })?.kind, "concurrency-limit");
    assert.equal(decideOverlapSkip({ recurring: false }, { forAutomation: 1, total: 9 }), null, "a one-time task starts");
    // countGoingRuns counts dispatched runs still marked running, for one task or for all.
    const running = `${a.automationId}:3`;
    await repo.upsertRunClaimed({ runId: running, automationId: a.automationId, workspaceKey: a.workspaceKey, scheduledAt: 3, trigger: "schedule" });
    await repo.markRunDispatch({ runId: running, dispatchStatus: "dispatched", sessionId: "s" });
    await repo.markRunOutcome(running, "running");
    assert.equal(await repo.countGoingRuns(a.automationId), 1);
    assert.equal(await repo.countGoingRuns(), 1);
    await repo.markRunOutcome(running, "succeeded");
    assert.equal(await repo.countGoingRuns(), 0);
  });
});

test("row 1781: the prompt is kept as an editable SKILL.md that wins at run time", async () => {
  await withService(async ({ service, repo, dir, skillRoot }) => {
    const created = await service.create({ ...base(dir), title: "Weekly report!", prompt: "Summarize the week." });
    const path = automationSkillPath(skillRoot, created.automationId);
    assert.equal(created.skillFilePath, path);
    const text = await readFile(path, "utf8");
    assert.match(text, /^---\nname: weekly-report\ndescription: "Weekly report!"\n---\n\nSummarize the week\.\n$/u);
    assert.equal(((await stat(path)).mode & 0o777).toString(8), "600");
    // The user edits the file in any editor: the page and the next run use the edited text.
    await writeFile(path, "---\nname: weekly-report\n---\n\nSummarize the week and list open pull requests.\n");
    assert.equal((await service.get(created.automationId))?.prompt, "Summarize the week and list open pull requests.");
    assert.equal((await service.list()).find((a) => a.automationId === created.automationId)?.prompt, "Summarize the week and list open pull requests.");
    const runPrompt = await resolveAutomationRunPrompt({ automationId: created.automationId, prompt: (await repo.get(created.automationId))!.prompt }, skillRoot);
    assert.match(runPrompt, /^Summarize the week and list open pull requests\./u);
    assert.ok(runPrompt.includes(path), "the running task is told where its instructions live so it can update them");
    // Saving other fields (no prompt sent) never writes an older text over the edited file.
    const renamed = await service.update(created.automationId, { title: "Weekly report v2" });
    assert.equal(renamed?.prompt, "Summarize the week and list open pull requests.");
    assert.equal(await readAutomationSkillPrompt(skillRoot, created.automationId), "Summarize the week and list open pull requests.");
    // An update of the prompt (the editor, or the agent's automation tools) writes the file.
    const updated = await service.update(created.automationId, { prompt: "Refined by the task itself." });
    assert.equal(updated?.prompt, "Refined by the task itself.");
    assert.equal(await readAutomationSkillPrompt(skillRoot, created.automationId), "Refined by the task itself.");
    assert.equal((await repo.get(created.automationId))?.prompt, "Refined by the task itself.", "the database mirror follows");
    // Without a file the stored prompt runs unchanged.
    await rm(join(skillRoot, created.automationId), { recursive: true });
    assert.equal(await resolveAutomationRunPrompt({ automationId: created.automationId, prompt: "stored" }, skillRoot), "stored");
    assert.equal((await service.get(created.automationId))?.skillFilePath, undefined);
    // A path-walking id is refused and deleting a task removes its folder.
    assert.throws(() => automationSkillPath(skillRoot, "../../etc"), /Invalid automation id/u);
    const gone = await service.create({ ...base(dir), title: "Gone" });
    assert.equal(await service.delete(gone.automationId), true);
    await assert.rejects(stat(join(skillRoot, gone.automationId)));
  });
});
