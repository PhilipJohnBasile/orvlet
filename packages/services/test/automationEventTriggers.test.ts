// specs/automation-triggers.md "Verification": storage, claiming and event detection. The GitHub
// triggers run against a fake `gh` on PATH; no test contacts GitHub.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { OrvletAutomation, OrvletAutomationEventState } from "@orvlet/shared";
import { createGitHubService } from "../src/git/githubService.js";
import { AutomationRepo } from "../src/session/automationRepo.js";
import { AutomationService } from "../src/session/automationService.js";
import {
  createAutomationEventMonitor,
  type AutomationEventFire,
} from "../src/session/automationEventMonitor.js";

const execFileAsync = promisify(execFile);

async function withTempDir(run: (dir: string) => Promise<void>): Promise<void> {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-event-trigger-test-")));
  try {
    await run(dir);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

test("event-triggered automations have no schedule, validate their trigger and claim like Run now", async () => {
  await withTempDir(async (dir) => {
    const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
    const service = new AutomationService(repo);
    try {
      const created = await service.create({
        title: "Lint on save",
        cronExpr: "*/5 * * * *",
        prompt: "Run the linter and fix problems.",
        workspacePath: dir,
        recurring: false,
        maxRuns: 3,
        eventTrigger: { kind: "file-changed", glob: "src/**/*.ts", debounceSeconds: 3 },
      });
      assert.equal(created.cronExpr, "");
      assert.equal(created.nextRunAt, undefined);
      assert.equal(created.recurring, true);
      assert.equal(created.maxRuns, undefined);
      assert.deepEqual(created.eventTrigger, { kind: "file-changed", glob: "src/**/*.ts", debounceSeconds: 3 });

      await assert.rejects(
        service.create({
          title: "Bad",
          cronExpr: "",
          prompt: "x",
          workspacePath: dir,
          recurring: true,
          eventTrigger: { kind: "file-changed", glob: "../outside/**", debounceSeconds: 3 },
        }),
        /'\.\.'/,
      );
      await assert.rejects(
        service.create({
          title: "Remote",
          cronExpr: "",
          prompt: "x",
          workspacePath: "/srv/app",
          workspaceIdentity: "remote:ssh:box:22:me:/srv/app",
          recurring: true,
          eventTrigger: { kind: "review-submitted" },
        }),
        /local projects/,
      );

      // The scheduler never claims it for the schedule.
      assert.deepEqual(await repo.claimDue(Date.now() + 365 * 86_400_000), []);
      const listed = await repo.listEventAutomations();
      assert.deepEqual(listed.map((entry) => entry.automation.automationId), [created.automationId]);
      assert.deepEqual(listed[0]?.eventState, {});

      // Event runs use the single-flight claim of Run now and keep their kind on the run row.
      const claimed = await repo.runNow(created.automationId, { now: Date.now(), eventTrigger: "file-changed" });
      assert.ok(claimed);
      assert.match(claimed.run.runId, new RegExp(`^${created.automationId}:event:`));
      assert.equal(claimed.run.trigger, "file-changed");
      assert.equal(await repo.isClaimed(created.automationId), true);
      assert.equal(
        await repo.runNow(created.automationId, { now: Date.now(), eventTrigger: "file-changed" }),
        null,
        "a second event while running is dropped",
      );
      assert.equal(await repo.markManualRunDispatched({ runId: claimed.run.runId, sessionId: "s1", dispatchedAt: Date.now() }), true);
      assert.equal((await repo.get(created.automationId))?.runCount, 1);
      await repo.releaseManualClaim(created.automationId, created.workspaceKey, claimed.run.runId);
      assert.equal(await repo.isClaimed(created.automationId), false);

      await repo.setEventState(created.automationId, { lastSignature: "x", observedAt: 1 });
      assert.deepEqual((await repo.listEventAutomations())[0]?.eventState, { lastSignature: "x", observedAt: 1 });

      // Editing the trigger resets the baseline; schedule edits are ignored while a trigger is set.
      const edited = await service.update(created.automationId, {
        eventTrigger: { kind: "github-checks-failed" },
        cronExpr: "0 9 * * *",
      });
      assert.deepEqual(edited?.eventTrigger, { kind: "github-checks-failed" });
      assert.equal(edited?.cronExpr, "");
      assert.deepEqual((await repo.listEventAutomations())[0]?.eventState, {});

      // Back to a schedule needs a valid cron expression and computes the next run.
      await assert.rejects(service.update(created.automationId, { eventTrigger: null }), /cron/);
      const scheduled = await service.update(created.automationId, { eventTrigger: null, cronExpr: "0 9 * * *" });
      assert.equal(scheduled?.eventTrigger, undefined);
      assert.equal(scheduled?.cronExpr, "0 9 * * *");
      assert.ok((scheduled?.nextRunAt ?? 0) > Date.now());
      assert.deepEqual(await repo.listEventAutomations(), []);
    } finally {
      repo.close();
    }
  });
});

// ---- GitHub triggers against a fake gh ----

const FAKE_GH = `#!/bin/sh
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
case "$1 $2" in
  "pr view") cat "$FAKE_GH_DIR/pr.json"; exit 0 ;;
  "pr checks") cat "$FAKE_GH_DIR/checks.json"; exit 1 ;;
esac
if [ "$1" = "api" ]; then cat "$FAKE_GH_DIR/reviews.json"; exit 0; fi
echo "unexpected: $*" >&2; exit 2
`;

function automationFor(repo: string, kind: "github-checks-failed" | "review-submitted"): OrvletAutomation {
  return {
    automationId: `automation-${kind}`,
    title: kind,
    cronExpr: "",
    prompt: "React to GitHub.",
    workspaceKey: repo,
    workspacePath: repo,
    locationKind: "local",
    recurring: true,
    eventTrigger: { kind },
    runCount: 0,
    enabled: true,
    lifecycleStatus: "active",
    dispatchStatus: "idle",
    dispatchAttempts: 0,
    createdAt: 1,
    updatedAt: 1,
  };
}

test("GitHub triggers baseline first, then fire once per new failing or review signature", async () => {
  await withTempDir(async (base) => {
    const repo = join(base, "repo");
    const bin = join(base, "bin");
    const ghDir = join(base, "gh");
    await mkdir(repo);
    await mkdir(bin);
    await mkdir(ghDir);
    await writeFile(join(bin, "gh"), FAKE_GH);
    await chmod(join(bin, "gh"), 0o755);
    const git = (...args: string[]) => execFileAsync("git", args, { cwd: repo });
    await git("init", "-q", "-b", "main");
    await git("config", "user.name", "Test");
    await git("config", "user.email", "test@example.invalid");
    await git("config", "commit.gpgsign", "false");
    await git("commit", "-q", "--allow-empty", "-m", "initial");
    await git("remote", "add", "origin", "git@github.com:acme/widgets.git");
    await git("switch", "-q", "-c", "feature");
    await git("config", "branch.feature.remote", "origin");
    await git("config", "branch.feature.merge", "refs/heads/feature");
    await writeFile(
      join(ghDir, "pr.json"),
      JSON.stringify({ number: 7, title: "Widgets", state: "OPEN", isDraft: false, url: "u", baseRefName: "main", headRefName: "feature" }),
    );
    const setChecks = (checks: Array<{ name: string; bucket: string; startedAt?: string }>) =>
      writeFile(join(ghDir, "checks.json"), JSON.stringify(checks.map((check) => ({ workflow: "CI", state: check.bucket, ...check }))));
    const setReviews = (reviews: Array<{ id: number; state: string }>) =>
      writeFile(join(ghDir, "reviews.json"), JSON.stringify(reviews.map((review) => ({ ...review, user: { login: "rev" } }))));
    await setChecks([{ name: "test", bucket: "pass" }]);
    await setReviews([{ id: 1, state: "COMMENTED" }]);

    const states = new Map<string, OrvletAutomationEventState>();
    const errors = new Map<string, string | null>();
    const fires: AutomationEventFire[] = [];
    let clock = 1_000_000;
    const monitor = createAutomationEventMonitor({
      github: createGitHubService({ env: () => ({ ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_GH_DIR: ghDir }) }),
      state: {
        async setEventState(id, state) {
          states.set(id, state);
        },
        async setEventError(id, error) {
          errors.set(id, error);
        },
        async isRunning() {
          return false;
        },
      },
      onFire: async (fire) => {
        fires.push(fire);
      },
      readPollIntervalSeconds: async () => 60,
      now: () => clock,
    });
    const checksAutomation = automationFor(repo, "github-checks-failed");
    const reviewAutomation = automationFor(repo, "review-submitted");
    const sync = async () => {
      await monitor.sync([
        { automation: checksAutomation, eventState: states.get(checksAutomation.automationId) ?? {}, running: false },
        { automation: reviewAutomation, eventState: states.get(reviewAutomation.automationId) ?? {}, running: false },
      ]);
      clock += 61_000;
    };

    await sync();
    assert.equal(fires.length, 0, "the first observation is only a baseline");
    assert.equal(states.get(checksAutomation.automationId)?.lastSignature, "ok:7");
    assert.equal(errors.get(checksAutomation.automationId), null);

    await setChecks([{ name: "test", bucket: "fail", startedAt: "t1" }, { name: "lint", bucket: "fail", startedAt: "t1" }]);
    await sync();
    assert.equal(fires.length, 1);
    assert.equal(fires[0]?.trigger, "github-checks-failed");
    assert.equal(fires[0]?.context, "Triggered by: CI checks failed on pull request #7 (CI/lint, CI/test).");
    assert.equal(fires[0]?.summary, "CI checks failed on #7");

    await sync();
    assert.equal(fires.length, 1, "the same failure fires once");

    // Polls wait for the visible interval.
    await setChecks([{ name: "test", bucket: "fail", startedAt: "t2" }]);
    clock -= 61_000;
    await monitor.sync([{ automation: checksAutomation, eventState: states.get(checksAutomation.automationId) ?? {}, running: false }]);
    assert.equal(fires.length, 1, "no poll before the interval elapsed");
    clock += 61_000;
    await sync();
    assert.equal(fires.length, 2, "a re-run that fails again is a new signature");

    await setReviews([{ id: 1, state: "COMMENTED" }, { id: 5, state: "CHANGES_REQUESTED" }]);
    await sync();
    const review = fires.find((fire) => fire.trigger === "review-submitted");
    assert.equal(review?.context, "Triggered by: a review (changes requested by rev) was submitted on pull request #7.");
    assert.equal(review?.summary, "Review (changes requested) on #7");
    await sync();
    assert.equal(fires.filter((fire) => fire.trigger === "review-submitted").length, 1);
    monitor.dispose();
  });
});

test("file-changed triggers debounce, ignore build folders and do not trigger themselves", async () => {
  const timers: Array<{ callback: () => void; at: number; cancelled: boolean }> = [];
  let clock = 0;
  let running = false;
  let emit: ((path: string | null) => void) | null = null;
  const fires: AutomationEventFire[] = [];
  const monitor = createAutomationEventMonitor({
    github: {} as never,
    state: {
      async setEventState() {},
      async setEventError() {},
      async isRunning() {
        return running;
      },
    },
    onFire: async (fire) => {
      fires.push(fire);
    },
    readPollIntervalSeconds: async () => 60,
    now: () => clock,
    setTimer: (callback, delayMs) => {
      const timer = { callback, at: clock + delayMs, cancelled: false };
      timers.push(timer);
      return { cancel: () => (timer.cancelled = true) };
    },
    watchFolder: (_root, onChange) => {
      emit = onChange;
      return { close() {} };
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const advance = async (ms: number) => {
    clock += ms;
    for (const timer of timers) {
      if (!timer.cancelled && timer.at <= clock) {
        timer.cancelled = true;
        timer.callback();
      }
    }
    await settle();
    await settle();
  };
  const automation: OrvletAutomation = {
    ...automationFor("/work/app", "github-checks-failed"),
    automationId: "automation-files",
    eventTrigger: { kind: "file-changed", glob: "src/**/*.ts", debounceSeconds: 2 },
  };
  await monitor.sync([{ automation, eventState: {}, running: false }]);
  assert.ok(emit);
  const change = async (path: string) => {
    emit!(path);
    await settle();
  };

  await change("src/a.ts");
  await change("node_modules/x/index.ts");
  await change("README.md");
  await advance(1_000);
  await change("/work/app/src/b.ts");
  await advance(1_500);
  assert.equal(fires.length, 0, "still inside the quiet period");
  await advance(1_000);
  assert.equal(fires.length, 1);
  assert.equal(fires[0]?.context, "Triggered by: files changed (src/a.ts, src/b.ts).");
  assert.equal(fires[0]?.summary, "Files changed: src/a.ts, src/b.ts");

  // Changes made by the run itself are dropped, and for the quiet period after it.
  running = true;
  await change("src/a.ts");
  await advance(3_000);
  running = false;
  await change("src/c.ts");
  await advance(3_000);
  assert.equal(fires.length, 1);
  await advance(3_000);
  await change("src/d.ts");
  await advance(2_500);
  assert.equal(fires.length, 2);
  assert.equal(fires[1]?.context, "Triggered by: files changed (src/d.ts).");
  monitor.dispose();
});

test("a file watcher that errors keeps its error until the automation is edited (no retry every tick)", async () => {
  const errors: Array<string | null> = [];
  let created = 0;
  let closed = 0;
  let fail: ((error: Error) => void) | null = null;
  const monitor = createAutomationEventMonitor({
    github: {} as never,
    state: {
      async setEventState() {},
      async setEventError(_id, error) {
        errors.push(error);
      },
      async isRunning() {
        return false;
      },
    },
    onFire: async () => {},
    readPollIntervalSeconds: async () => 60,
    watchFolder: (_root, _onChange, onError) => {
      created += 1;
      fail = onError;
      return { close: () => (closed += 1) };
    },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const automation: OrvletAutomation = {
    ...automationFor("/work/app", "github-checks-failed"),
    automationId: "automation-watch-error",
    eventTrigger: { kind: "file-changed", glob: "**/*", debounceSeconds: 2 },
  };
  await monitor.sync([{ automation, eventState: {}, running: false }]);
  assert.equal(created, 1);
  fail!(new Error("EMFILE: too many open files"));
  await settle();
  assert.equal(closed, 1, "the failed watcher is closed");
  assert.match(errors.at(-1) ?? "", /Could not watch the project folder: EMFILE/u);
  // Scheduler ticks neither recreate the watcher nor clear the error.
  for (let tick = 0; tick < 3; tick += 1) await monitor.sync([{ automation, eventState: {}, running: false }]);
  await settle();
  assert.equal(created, 1);
  assert.match(errors.at(-1) ?? "", /EMFILE/u);
  // Editing the trigger retries.
  const edited = { ...automation, eventTrigger: { kind: "file-changed" as const, glob: "src/**", debounceSeconds: 2 } };
  await monitor.sync([{ automation: edited, eventState: {}, running: false }]);
  await settle();
  assert.equal(created, 2);
  assert.equal(errors.at(-1), null);
  monitor.dispose();
});

test("resuming a paused event automation starts from a new baseline", async () => {
  await withTempDir(async (dir) => {
    const repo = new AutomationRepo(join(dir, "tasks-index.sqlite"));
    const service = new AutomationService(repo);
    try {
      const created = await service.create({
        title: "CI",
        cronExpr: "",
        prompt: "Fix CI.",
        workspacePath: dir,
        recurring: true,
        eventTrigger: { kind: "github-checks-failed" },
      });
      await repo.setEventState(created.automationId, { lastSignature: "ok:7", observedAt: 1 });
      // Enabling an automation that is already enabled keeps its baseline.
      await service.setEnabled(created.automationId, true);
      assert.deepEqual((await repo.listEventAutomations())[0]?.eventState, { lastSignature: "ok:7", observedAt: 1 });
      await service.setEnabled(created.automationId, false);
      assert.deepEqual(await repo.listEventAutomations(), []);
      // CI failed while paused; resuming must not fire for that state on the first observation.
      await service.setEnabled(created.automationId, true);
      assert.deepEqual((await repo.listEventAutomations())[0]?.eventState, {});
    } finally {
      repo.close();
    }
  });
});

test("event-triggered tasks are titled by the automation and the event, never the trigger line", async () => {
  const { automationEventTaskTitle } = await import("../src/session/automationEventMonitor.js");
  assert.equal(automationEventTaskTitle("Fix CI", "CI checks failed on #7"), "Fix CI · CI checks failed on #7");
  assert.equal(automationEventTaskTitle("  ", "CI checks failed on #7"), "CI checks failed on #7");
  const long = automationEventTaskTitle(
    "Keep the documentation in sync with the source tree",
    "Files changed: src/a-very-long-file-name.ts, src/another-long-file-name.ts and 3 more",
  );
  assert.ok(long.length <= 80, long);
  assert.ok(long.startsWith("Keep the documentation in sync with the source tree · Files changed"), long);
  assert.ok(long.endsWith("…"), long);
  assert.equal(long.includes("Triggered by"), false);
});

test("the Host's cron-run message carries an optional task title", async () => {
  const { hostCronRunMessageSchema } = await import("@orvlet/shared");
  const base = { type: "cron-run", automationId: "a", runId: "a:event:1", workspacePath: "/w", prompt: "Fix it" };
  assert.equal(hostCronRunMessageSchema.parse({ ...base, title: "Fix CI · CI checks failed on #7" }).title, "Fix CI · CI checks failed on #7");
  assert.equal(hostCronRunMessageSchema.parse(base).title, undefined);
});
