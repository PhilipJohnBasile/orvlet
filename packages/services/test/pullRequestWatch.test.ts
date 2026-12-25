// specs/pull-request-watch.md "Verification": the watch service against a fake `gh` on PATH, a fake
// task gate and a recording sender. No test contacts GitHub.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { PullRequestWatchChangeEvent, PullRequestWatchSettings } from "@orvlet/shared";
import { createGitHubService } from "../src/git/githubService.js";
import {
  createPullRequestWatchService,
  type PullRequestWatchTaskActivity,
} from "../src/pull-request-watch/pullRequestWatchService.js";
import { createMemoryPullRequestWatchStore } from "../src/pull-request-watch/pullRequestWatchStore.js";
import {
  actionsRunIdFromLink,
  nextReviewBatch,
  truncateLogs,
} from "../src/pull-request-watch/pullRequestWatchMessages.js";

const execFileAsync = promisify(execFile);

// Responses come from files in $FAKE_GH_DIR so each test step can change what GitHub "reports".
const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_DIR/calls.log"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ -f "$FAKE_GH_DIR/auth-error" ]; then echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4; fi
case "$1 $2" in
  "pr view") cat "$FAKE_GH_DIR/pr.json"; exit 0 ;;
  "pr checks") cat "$FAKE_GH_DIR/checks.json"; exit 1 ;;
  "pr merge") echo "merged"; exit 0 ;;
  "run view") cat "$FAKE_GH_DIR/run-$3.log"; exit 0 ;;
esac
if [ "$1" = "api" ]; then cat "$FAKE_GH_DIR/comments.json"; exit 0; fi
echo "unexpected: $*" >&2; exit 2
`;

const SHA_A = "a".repeat(40);
const SHA_B = "b".repeat(40);
const SHA_C = "c".repeat(40);
const BASE = "0".repeat(40);

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

interface Harness {
  repo: string;
  dir: string;
  sent: Array<{ taskId: string; traceId: string; content: string }>;
  events: PullRequestWatchChangeEvent[];
  activity: { value: PullRequestWatchTaskActivity };
  sendError: { value: Error | null };
  /** Runs once inside the next activity check (between evaluation and sending). */
  duringActivity: { value: (() => Promise<void>) | null };
  store: ReturnType<typeof createMemoryPullRequestWatchStore>;
  service: ReturnType<typeof createPullRequestWatchService>;
  setPr(fields: Partial<Record<string, unknown>>): Promise<void>;
  setChecks(checks: Array<{ name: string; bucket: string; link?: string }>): Promise<void>;
  setComments(comments: Array<{ id: number; body: string; path?: string; line?: number }>): Promise<void>;
  calls(): Promise<string[]>;
}

const REACTIONS = { fixFailingCi: true, addressReviewComments: true, resolveMergeConflicts: true };

async function withHarness(
  run: (harness: Harness) => Promise<void>,
  settings?: Partial<PullRequestWatchSettings>,
): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-prwatch-test-")));
  const repo = join(base, "repo");
  const dir = join(base, "gh");
  const bin = join(base, "bin");
  try {
    await mkdir(repo);
    await mkdir(dir);
    await mkdir(bin);
    await writeFile(join(bin, "gh"), FAKE_GH);
    await chmod(join(bin, "gh"), 0o755);
    await writeFile(join(dir, "calls.log"), "");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
    await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");

    let pr: Record<string, unknown> = {
      number: 7,
      title: "Add widgets",
      state: "OPEN",
      isDraft: false,
      url: "https://github.com/acme/widgets/pull/7",
      baseRefName: "main",
      headRefName: "feature",
      author: { login: "octo" },
      reviewDecision: "REVIEW_REQUIRED",
      mergeable: "MERGEABLE",
      mergeStateStatus: "BLOCKED",
      headRefOid: SHA_A,
      baseRefOid: BASE,
      updatedAt: "2026-01-01T00:00:00Z",
    };
    const setPr = async (fields: Partial<Record<string, unknown>>) => {
      pr = { ...pr, ...fields };
      await writeFile(join(dir, "pr.json"), JSON.stringify(pr));
    };
    const setChecks = async (checks: Array<{ name: string; bucket: string; link?: string }>) => {
      await writeFile(
        join(dir, "checks.json"),
        JSON.stringify(checks.map((check) => ({ workflow: "CI", state: check.bucket, link: "", ...check }))),
      );
    };
    const setComments = async (comments: Array<{ id: number; body: string; path?: string; line?: number }>) => {
      await writeFile(
        join(dir, "comments.json"),
        JSON.stringify(
          comments.map((comment) => ({
            id: comment.id,
            user: { login: "reviewer" },
            path: comment.path ?? "src/a.ts",
            line: comment.line ?? 3,
            diff_hunk: "@@ -1 +1 @@\n-old\n+new",
            body: comment.body,
            html_url: `https://github.com/acme/widgets/pull/7#discussion_r${comment.id}`,
            created_at: "2026-01-01T00:00:00Z",
          })),
        ),
      );
    };
    await setPr({});
    await setChecks([{ name: "build", bucket: "pass" }]);
    await setComments([]);
    await writeFile(join(dir, "run-555.log"), "\u001b[31mError: expected 2 but got 3\u001b[0m\n  at test/a.test.ts:4\n");

    const github = createGitHubService({
      env: () => ({ ...process.env, PATH: `${bin}:/usr/bin:/bin`, FAKE_GH_DIR: dir }),
    });
    const sent: Harness["sent"] = [];
    const activity = { value: "idle" as PullRequestWatchTaskActivity };
    const sendError = { value: null as Error | null };
    const duringActivity: Harness["duringActivity"] = { value: null };
    let clock = 1_000_000;
    const store = createMemoryPullRequestWatchStore(
      settings ? { settings: { pollIntervalSeconds: 60, maxAttempts: 3, ...settings } } : undefined,
    );
    const service = createPullRequestWatchService({
      store,
      github,
      hostId: "host-test",
      now: () => (clock += 1_000),
      setTimer: () => ({ cancel() {} }),
      tasks: {
        async getActivity() {
          const hook = duringActivity.value;
          duringActivity.value = null;
          await hook?.();
          return activity.value;
        },
        async sendFollowUp(ref, input) {
          if (sendError.value) throw sendError.value;
          sent.push({ taskId: ref.taskId, traceId: input.traceId, content: input.content });
        },
      },
    });
    const events: PullRequestWatchChangeEvent[] = [];
    service.onDidChangeWatch((event) => events.push(event));
    await run({
      repo,
      dir,
      sent,
      events,
      activity,
      sendError,
      duringActivity,
      store,
      service,
      setPr,
      setChecks,
      setComments,
      calls: async () => (await readFile(join(dir, "calls.log"), "utf8")).split("\n").filter(Boolean),
    });
    service.dispose();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

async function watch(harness: Harness, overrides?: { autoMerge?: boolean; reactions?: Partial<typeof REACTIONS> }) {
  const result = await harness.service.setWatch({
    workspacePath: harness.repo,
    taskId: "task-1",
    number: 7,
    reactions: { ...REACTIONS, ...overrides?.reactions },
    autoMerge: { enabled: overrides?.autoMerge ?? false, method: "squash" },
  });
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  // setWatch queues an immediate check; wait for it through the same queue.
  await harness.service.tick();
  return result.ok ? result.value.watchId : "";
}

test("a new CI failure sends one follow-up with the failed log, and the same failure is not sent again", async () => {
  await withHarness(async (harness) => {
    await harness.setChecks([
      { name: "build", bucket: "pass" },
      { name: "test", bucket: "fail", link: "https://github.com/acme/widgets/actions/runs/555/job/9" },
    ]);
    const watchId = await watch(harness);
    assert.equal(harness.sent.length, 1);
    const [first] = harness.sent;
    assert.equal(first?.taskId, "task-1");
    assert.match(first!.traceId, new RegExp(`^prwatch:${watchId}:[0-9a-f]{16}$`));
    assert.match(first!.content, /CI checks failed on pull request #7/);
    assert.match(first!.content, /CI \/ test/);
    assert.match(first!.content, /Error: expected 2 but got 3/);
    // eslint-disable-next-line no-control-regex -- asserting that ANSI escapes were removed.
    assert.doesNotMatch(first!.content, /\u001b\[/, "ANSI codes are stripped");
    assert.ok((await harness.calls()).some((call) => call.startsWith("run view 555 ")));

    await harness.service.tick();
    await harness.service.tick();
    assert.equal(harness.sent.length, 1, "the same signature is sent once");
    const view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.status, "ci-failing");
    assert.equal(view?.signals.ci.attempts, 1);
    assert.ok(harness.events.some((event) => event.followUp === "ci"));
  });
});

test("stops after the attempt limit and reports the exhausted signal once", async () => {
  await withHarness(
    async (harness) => {
      await harness.setChecks([{ name: "test", bucket: "fail" }]);
      await watch(harness, { reactions: { addressReviewComments: false } });
      assert.equal(harness.sent.length, 1);
      await harness.setPr({ headRefOid: SHA_B });
      await harness.service.tick();
      assert.equal(harness.sent.length, 2, "a new head with a failure is a new signature");
      await harness.setPr({ headRefOid: SHA_C });
      await harness.service.tick();
      await harness.service.tick();
      assert.equal(harness.sent.length, 2, "nothing is sent after the limit");
      const exhausted = harness.events.filter((event) => event.exhausted === "ci");
      assert.equal(exhausted.length, 1);
      const view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(view?.signals.ci.exhausted, true);

      // Reset attempts lets the watch react again; a passing run clears the signal as well.
      const reset = await harness.service.resetAttempts({ watchId: view!.watchId });
      assert.equal(reset.ok, true);
      await harness.service.tick();
      assert.equal(harness.sent.length, 3);
      await harness.setChecks([{ name: "test", bucket: "pass" }]);
      await harness.service.tick();
      const cleared = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(cleared?.signals.ci.attempts, 0);
    },
    { maxAttempts: 2 },
  );
});

test("never sends while the task is running or waiting for approval", async () => {
  await withHarness(async (harness) => {
    harness.activity.value = "busy";
    await harness.setChecks([{ name: "test", bucket: "fail" }]);
    await watch(harness);
    await harness.service.tick();
    assert.equal(harness.sent.length, 0);
    harness.activity.value = "unknown";
    await harness.service.tick();
    assert.equal(harness.sent.length, 0, "an unobserved task is treated as not idle");
    harness.activity.value = "idle";
    await harness.service.tick();
    assert.equal(harness.sent.length, 1);
    const view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.signals.ci.attempts, 1, "deferred evaluations are not attempts");
  });
});

test("review comments are sent one batch at a time and the cursor moves only after acceptance", async () => {
  await withHarness(async (harness) => {
    await harness.setComments([
      { id: 12, body: "Rename this" },
      { id: 11, body: "Add a test", path: "src/b.ts", line: 9 },
    ]);
    harness.sendError.value = new Error("runtime rejected the command");
    await watch(harness);
    const failed = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(failed?.reviewCursor, 0, "a rejected send does not advance the cursor");
    assert.equal(failed?.paused?.reason, "error");
    assert.match(failed?.paused?.message ?? "", /runtime rejected the command/);

    harness.sendError.value = null;
    const resumed = await harness.service.resumeWatch({ watchId: failed!.watchId });
    assert.equal(resumed.ok, true);
    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0]!.content, /Reviewers left 2 comments/);
    assert.ok(harness.sent[0]!.content.indexOf("src/b.ts:9") < harness.sent[0]!.content.indexOf("src/a.ts:3"));
    let view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.reviewCursor, 12);

    // A new comment arrives while the agent works: nothing is sent until the task is idle again.
    await harness.setComments([
      { id: 11, body: "Add a test" },
      { id: 12, body: "Rename this" },
      { id: 20, body: "Also update the docs" },
    ]);
    harness.activity.value = "busy";
    await harness.service.tick();
    assert.equal(harness.sent.length, 1);
    harness.activity.value = "idle";
    await harness.service.tick();
    assert.equal(harness.sent.length, 2);
    assert.match(harness.sent[1]!.content, /Reviewers left 1 comment on/);
    assert.match(harness.sent[1]!.content, /Also update the docs/);
    assert.doesNotMatch(harness.sent[1]!.content, /Rename this/);
    view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.reviewCursor, 20);
  });
});

test("merge conflicts send one follow-up per head and base", async () => {
  await withHarness(async (harness) => {
    await harness.setPr({ mergeable: "CONFLICTING", mergeStateStatus: "DIRTY" });
    await watch(harness);
    assert.equal(harness.sent.length, 1);
    assert.match(harness.sent[0]!.content, /merge conflicts with main/);
    await harness.service.tick();
    assert.equal(harness.sent.length, 1);
    const view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.status, "conflicts");
  });
});

test("auto-merge only offers; confirm merges the confirmed head, decline is remembered per head", async () => {
  await withHarness(async (harness) => {
    await harness.setPr({ reviewDecision: "APPROVED", mergeStateStatus: "CLEAN" });
    const watchId = await watch(harness, { autoMerge: true });
    let view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.status, "mergeable");
    assert.equal(view?.mergeOffer?.headSha, SHA_A);
    assert.ok(!(await harness.calls()).some((call) => call.startsWith("pr merge")), "never merges by itself");

    const declined = await harness.service.declineMerge({ watchId });
    assert.equal(declined.ok, true);
    await harness.service.tick();
    view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.mergeOffer, undefined, "a declined head is not offered again");

    await harness.setPr({ headRefOid: SHA_B });
    await harness.service.tick();
    view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.mergeOffer?.headSha, SHA_B);

    const stale = await harness.service.confirmMerge({ watchId, headSha: SHA_A });
    assert.equal(stale.ok, false, "a confirmation for an older head is refused");

    await harness.setPr({ state: "MERGED" });
    const merged = await harness.service.confirmMerge({ watchId, headSha: SHA_B });
    assert.equal(merged.ok, true);
    const mergeCall = (await harness.calls()).find((call) => call.startsWith("pr merge"));
    assert.equal(mergeCall, `pr merge 7 --repo=github.com/acme/widgets --squash --match-head-commit=${SHA_B}`);
    view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.paused?.reason, "merged");
    assert.equal(view?.status, "merged");
  });
});

test("a GitHub error pauses the watch until the user resumes it", async () => {
  await withHarness(async (harness) => {
    await watch(harness);
    await writeFile(join(harness.dir, "auth-error"), "1");
    await harness.service.tick();
    const view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.paused?.reason, "error");
    assert.match(view?.paused?.message ?? "", /not signed in/);
    const before = (await harness.calls()).length;
    await harness.service.tick();
    assert.equal((await harness.calls()).length, before, "a paused watch makes no requests");
  });
});

test("one pull request can be watched by one task, and remote projects are refused", async () => {
  await withHarness(async (harness) => {
    await watch(harness);
    const other = await harness.service.setWatch({
      workspacePath: harness.repo,
      taskId: "task-2",
      number: 7,
      reactions: REACTIONS,
      autoMerge: { enabled: false, method: "merge" },
    });
    assert.equal(other.ok, false);
    const remote = await harness.service.setWatch({
      workspacePath: "/srv/app",
      workspaceIdentity: "remote:ssh:build-box:22:me:/srv/app",
      taskId: "task-3",
      number: 7,
      reactions: REACTIONS,
      autoMerge: { enabled: false, method: "merge" },
    });
    assert.equal(remote.ok, false);
    assert.match(remote.ok ? "" : remote.error.message, /local projects/);
  });
});

test("message helpers: run ids, batching and log truncation", () => {
  assert.equal(actionsRunIdFromLink("https://github.com/a/b/actions/runs/123/job/4"), "123");
  assert.equal(actionsRunIdFromLink("https://ci.example/build/1"), null);
  const batch = nextReviewBatch(
    Array.from({ length: 30 }, (_, index) => ({
      id: 100 - index,
      author: null,
      path: "a",
      line: null,
      startLine: null,
      diffHunk: "",
      body: "x",
      url: "",
      createdAt: "",
    })),
    75,
  );
  assert.equal(batch.length, 20);
  assert.equal(batch[0]?.id, 76);
  const { logs, truncated } = truncateLogs([{ runId: "1", text: "x".repeat(20_000) }], 1_000);
  assert.equal(truncated, true);
  assert.equal(logs[0]?.text?.length, 1_000);
});

// specs/task-quick-actions.md §2: auto-archive when the PR merges or closes.
test("auto-archive: pending when the PR ends, claimed once, then reported", async () => {
  await withHarness(async (harness) => {
    const watchId = await watch(harness);
    let view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.autoArchive?.enabled, false, "off by default");
    const enabled = await harness.service.updateWatch({ watchId, autoArchive: true });
    assert.equal(enabled.ok, true);

    await harness.setPr({ state: "MERGED" });
    await harness.service.tick();
    view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.paused?.reason, "merged");
    assert.equal(view?.autoArchive?.state, "pending");

    assert.deepEqual(await harness.service.claimAutoArchive({ watchId }), { claimed: true });
    assert.deepEqual(await harness.service.claimAutoArchive({ watchId }), { claimed: false }, "only one claim");
    await harness.service.reportAutoArchive({ watchId, outcome: "skipped-dirty" });
    view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.autoArchive?.state, "done");
    assert.equal(view?.autoArchive?.outcome, "skipped-dirty");
    await harness.service.tick();
    view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(view?.autoArchive?.state, "done", "a paused watch is not re-evaluated");
  });
});

test("auto-archive: the Settings default applies to new watches; turning it off drops a pending claim", async () => {
  await withHarness(
    async (harness) => {
      const watchId = await watch(harness);
      let view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(view?.autoArchive?.enabled, true);
      await harness.setPr({ state: "CLOSED" });
      await harness.service.tick();
      view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(view?.paused?.reason, "closed");
      assert.equal(view?.autoArchive?.state, "pending");
      await harness.service.updateWatch({ watchId, autoArchive: false });
      assert.deepEqual(await harness.service.claimAutoArchive({ watchId }), { claimed: false });
      // Turning it on again after the PR ended makes it pending again.
      await harness.service.updateWatch({ watchId, autoArchive: true });
      view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(view?.autoArchive?.state, "pending");
    },
    { autoArchiveOnPrEnd: true },
  );
});

test("no follow-up is sent when watching was turned off or another Host took the lease meanwhile", async () => {
  await withHarness(async (harness) => {
    await harness.setChecks([{ name: "test", bucket: "fail" }]);
    // The user turns watching off while the poll is deciding.
    harness.duringActivity.value = async () => {
      const [record] = (await harness.store.read()).watches;
      await harness.service.removeWatch({ watchId: record!.watchId });
    };
    await watch(harness);
    assert.equal(harness.sent.length, 0, "a removed watch sends nothing");

    // Another window's Host takes the lease (Check now there) while this Host is polling.
    const watchId = await (async () => {
      harness.duringActivity.value = async () => {
        await harness.store.mutate((state) => {
          state.watches[0]!.lease = { hostId: "other-host", expiresAt: Number.MAX_SAFE_INTEGER };
        });
      };
      const result = await harness.service.setWatch({
        workspacePath: harness.repo,
        taskId: "task-1",
        number: 7,
        reactions: REACTIONS,
        autoMerge: { enabled: false, method: "squash" },
      });
      assert.equal(result.ok, true);
      await harness.service.tick();
      return result.ok ? result.value.watchId : "";
    })();
    assert.equal(harness.sent.length, 0, "only the lease holder sends");
    const [record] = (await harness.store.read()).watches;
    assert.equal(record?.watchId, watchId);
    assert.deepEqual(record?.signals.ci.sentSignatures, []);
  });
});

// ledger row 1827 (specs/session-pull-request-links.md, "Auto-archive"): a pull request the task created
// is watched for its end only, and the existing auto-archive claim then handles the task.
const LINK = { host: "github.com", owner: "acme", repo: "widgets", number: 7 };

test("row 1827: a created pull request gets a status-only watch when Auto-archive is on, and its merge makes the archive pending", async () => {
  await withHarness(
    async (harness) => {
      const outcome = await harness.service.adoptLinkedPullRequests({ workspacePath: harness.repo, taskId: "task-1", links: [{ ...LINK, number: 3 }, LINK] });
      assert.equal(outcome, "watching");
      let view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(view?.number, 7, "the newest link is watched");
      assert.deepEqual(view?.reactions, { fixFailingCi: false, addressReviewComments: false, resolveMergeConflicts: false });
      assert.equal(view?.autoMerge.enabled, false);
      assert.equal(view?.autoArchive?.enabled, true);
      assert.equal(harness.sent.length, 0);

      // The check runs, a failing check sends nothing because no reaction is on.
      await harness.setChecks([{ name: "test", bucket: "fail" }]);
      await harness.service.tick();
      assert.equal(harness.sent.length, 0, "a status-only watch never sends a follow-up");

      await harness.setPr({ state: "MERGED" });
      await harness.service.tick();
      view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(view?.paused?.reason, "merged");
      assert.equal(view?.autoArchive?.state, "pending");
      assert.deepEqual(await harness.service.claimAutoArchive({ watchId: view!.watchId }), { claimed: true });
      assert.deepEqual(await harness.service.claimAutoArchive({ watchId: view!.watchId }), { claimed: false }, "claimed once");
    },
    { autoArchiveOnPrEnd: true },
  );
});

test("row 1827: with the setting off, for an existing watch, another repository or a remote task nothing is watched", async () => {
  await withHarness(async (harness) => {
    const adopt = (links = [LINK], workspaceIdentity?: string) =>
      harness.service.adoptLinkedPullRequests({ workspacePath: harness.repo, taskId: "task-1", links, ...(workspaceIdentity ? { workspaceIdentity } : {}) });
    assert.equal(await adopt(), "setting-off");
    assert.deepEqual(await harness.service.listWatches(), []);
    await harness.service.updateSettings({ autoArchiveOnPrEnd: true });
    assert.equal(await adopt([{ ...LINK, repo: "gadgets" }]), "repository-mismatch");
    assert.equal(await adopt([LINK], "remote:ssh:build-box:22:me:/srv/app"), "remote");
    assert.deepEqual(await harness.service.listWatches(), []);
    assert.equal(await adopt(), "watching");
    assert.equal(await adopt(), "already-watched", "a second report does not replace the watch");
    // A user's own watch keeps its reactions: adoption never changes it.
    await harness.service.removeWatch({ watchId: (await harness.service.listWatches())[0]!.watchId });
    await watch(harness);
    assert.equal(await adopt(), "already-watched");
    assert.equal((await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" }))?.reactions.fixFailingCi, true);
  });
});

test("row 3075: a snoozed task gets no follow-up, wakes once with a note naming the change, and stays paused", async () => {
  await withHarness(async (harness) => {
    const watchId = await watch(harness);
    assert.equal(harness.sent.length, 0);
    const snoozed = await harness.service.snoozeWatch({ watchId });
    assert.equal(snoozed.ok && snoozed.value.snooze?.state, "snoozed");

    // Nothing changed: still asleep after more polls.
    await harness.service.tick();
    assert.equal((await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" }))?.snooze?.state, "snoozed");

    // A check fails while snoozed: the watch would normally send a CI follow-up; it wakes instead and sends nothing.
    await harness.setChecks([{ name: "test", bucket: "fail", link: "https://github.com/acme/widgets/actions/runs/555/job/9" }]);
    await harness.service.tick();
    const woke = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
    assert.equal(woke?.snooze?.state, "woke");
    assert.deepEqual(woke?.snooze?.reasons, ["check"]);
    assert.match(woke?.snooze?.note ?? "", /CI \/ test failed/u);
    assert.equal(woke?.paused?.reason, "user");
    assert.equal(harness.sent.length, 0, "waking does not run the agent");
    await harness.service.tick();
    assert.equal(harness.sent.length, 0, "and neither do later polls while the watch stays paused");

    // Dismissing the note ends the snooze record; resuming (the user's choice) lets the usual reaction run.
    const cleared = await harness.service.clearSnooze({ watchId });
    assert.equal(cleared.ok && cleared.value.snooze, undefined);
    await harness.service.resumeWatch({ watchId });
    assert.equal(harness.sent.length, 1);
  });
});

test("row 3075: a new review comment, a conflict and a merge each wake a snoozed task", async () => {
  for (const [label, change, reason] of [
    ["comment", async (h: Harness) => h.setComments([{ id: 11, body: "please rename" }]), "comment"],
    ["conflict", async (h: Harness) => h.setPr({ mergeable: "CONFLICTING" }), "conflict"],
    ["merge", async (h: Harness) => h.setPr({ state: "MERGED" }), "merged"],
  ] as const) {
    await withHarness(async (harness) => {
      const watchId = await watch(harness);
      await harness.service.snoozeWatch({ watchId });
      await change(harness);
      await harness.service.tick();
      const view = await harness.service.getWatch({ workspacePath: harness.repo, taskId: "task-1" });
      assert.equal(view?.snooze?.state, "woke", label);
      assert.ok(view?.snooze?.reasons?.includes(reason), `${label}: ${JSON.stringify(view?.snooze)}`);
      assert.equal(harness.sent.length, 0, `${label}: no agent turn`);
    });
  }
});

test("row 3075: a paused or ended watch cannot be snoozed", async () => {
  await withHarness(async (harness) => {
    const watchId = await watch(harness);
    await harness.setPr({ state: "MERGED" });
    await harness.service.tick();
    const refused = await harness.service.snoozeWatch({ watchId });
    assert.equal(refused.ok, false);
  });
});
