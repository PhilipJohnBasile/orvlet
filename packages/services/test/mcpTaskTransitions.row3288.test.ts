import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { emptyPullRequestWatchSignals, type GitHubCheck, type GitHubPullRequestDetails } from "@orvlet/shared";
import { milestonePageSchema, type MilestoneFilter, type MilestoneName } from "@orvlet/shared/mcp-events-publisher";
import { sessionSummarySchema } from "@orvlet/shared/orvlet-protocol-v4";
import { createCollabInboxOwner } from "../src/collab-inbox/collabInboxOwner.js";
import { createMcpTaskReporter, MilestoneHub } from "../src/mcp-events/index.js";
import { projectMcpMilestones } from "../src/mcp-events/projectMilestones.js";
import { createPullRequestWatchService } from "../src/pull-request-watch/pullRequestWatchService.js";
import { createMemoryPullRequestWatchStore } from "../src/pull-request-watch/pullRequestWatchStore.js";

const local = { workspacePath: "/private/workspace", taskId: "task" };
const remote = { ...local, workspaceIdentity: "remote:ssh:private:22:user:/private/workspace", remoteSessionId: "private-lease" };
const signal = new AbortController().signal;

async function observe(t: TestContext) {
  const hub = new MilestoneHub();
  t.after(() => hub.close());
  const head = await hub.poll({ name: "task.guest_request", cursor: null }, [], signal);
  const read = async (name: MilestoneName, args: MilestoneFilter = {}, scope: string[] = []) => {
    const page = await hub.poll({ name, cursor: head.cursor, arguments: args }, scope, signal);
    const { events } = milestonePageSchema.parse(page);
    assert.doesNotMatch(JSON.stringify(events), /private|remote:ssh|\/workspace/u);
    return events.map(({ data }) => data);
  };
  return { hub, read, publish: hub.publish.bind(hub) };
}

test("held requests publish once, settle only on removal, and keep the exact remote scope", async (t) => {
  const { read, publish } = await observe(t);
  const root = await mkdtemp(join(tmpdir(), "mcp-guest-"));
  let refuse = true;
  const owner = createCollabInboxOwner({
    rootDir: () => root,
    reportMcpTransition: createMcpTaskReporter(publish, { getTaskMeta: async () => remote }),
    tasks: { async sendPrompt() { if (refuse) throw new Error("Refused"); } },
    logger: { warn() {}, info() {} },
  });
  t.after(async () => { await owner.dispose(); await rm(root, { recursive: true, force: true }); });
  const ref = (requestId: string) => ({ requestId, sessionId: "private-share", task: remote });
  const hold = (id: string) => owner.hold({
    ...ref(id), guestId: "private-guest-id", guest: "private-name", text: "private-question", files: [],
  });
  assert.ok((await hold("one")).ok);
  assert.ok((await hold("one")).ok);
  assert.equal((await owner.send(ref("one"))).ok, false);
  assert.deepEqual(await read("task.guest_request_resolved"), []);
  refuse = false;
  assert.ok((await owner.send(ref("one"))).ok);
  await owner.dismiss(ref("one"));
  await hold("two");
  await owner.dismiss(ref("two"));
  await hold("three");
  await owner.cancel(ref("three"));
  await hold("four");
  await owner.endShare({ sessionId: "private-share" });
  assert.equal((await hold("five")).ok, false);
  const held = await read("task.guest_request", { taskIds: ["task"] }, [remote.workspaceIdentity]);
  assert.deepEqual(held.map((event) => event.id), ["one", "two", "three", "four"]);
  assert.deepEqual((await read("task.guest_request_resolved")).map((event) => [
    event.id, "resolution" in event && event.resolution,
  ]), [["one", "sent"], ["two", "dismissed"], ["three", "closed"], ["four", "closed"]]);
  assert.deepEqual(await read("task.guest_request", {}, [local.workspacePath]), []);
  assert.deepEqual(await read("task.guest_request", { projectIds: [local.workspacePath] }), []);
  assert.deepEqual(await read("task.guest_request", { projectIds: [remote.workspaceIdentity] }), held);
  assert.deepEqual(await read("task.guest_request", { projectIds: [held[0]!.projectId] }), held);
  assert.deepEqual(await read("task.guest_request", { runIds: ["one"] }), []);
  assert.deepEqual(await read("task.guest_request", { workflowRunIds: ["one"] }), []);
});

test("unbound, mismatched and unavailable metadata stay silent and child tasks require opt-in", async (t) => {
  const { read, publish } = await observe(t);
  const change = { requestId: "child", at: Date.now() };
  const report = createMcpTaskReporter(publish, { getTaskMeta: async () => ({ ...remote, parentTaskId: "parent" }) })!;
  await report({ ...local, remoteSessionId: "private-lease" }, change);
  await report({ ...remote, workspaceIdentity: "remote:ssh:other:22:user:/private/workspace" }, change);
  await report({ ...remote, taskId: "other" }, change);
  await createMcpTaskReporter(publish, { getTaskMeta: async () => null })!(remote, change);
  await createMcpTaskReporter(publish, { getTaskMeta: async () => { throw new Error("locked"); } })!(remote, change);
  assert.deepEqual(await read("task.guest_request", { includeChildren: true }), []);
  await report(remote, change);
  assert.deepEqual(await read("task.guest_request"), []);
  assert.equal((await read("task.guest_request", { includeChildren: true })).length, 1);
});

test("project filters retain exact local keys and opaque IDs without exposing routing paths", async (t) => {
  const { read, publish } = await observe(t);
  const summary = (workspaceId: string) => sessionSummarySchema.parse({
    workspaceId, sessionId: "task", phase: "running", title: "private-title", sessionEnded: false,
    hasBackgroundWork: false, createdAt: 10, lastActivityAt: 20,
    actionTurn: { turnId: "run", sequence: 1, settled: false },
    pendingInteraction: { interactionId: "approval", kind: "permission" },
  });
  projectMcpMilestones(publish, local, undefined, summary(local.workspacePath));
  const [event] = await read("task.needs_input", { projectIds: [local.workspacePath] });
  assert.match(event!.projectId, /^project_[A-Za-z0-9_-]{43}$/u);
  const report = createMcpTaskReporter(publish, { getTaskMeta: async () => local })!;
  await report(local, { requestId: "same-project", at: Date.now() });
  assert.equal((await read("task.guest_request", { projectIds: [event!.projectId] })).length, 1);
  projectMcpMilestones(publish, remote, undefined, summary("opaque-project"));
  assert.equal((await read("task.needs_input", { projectIds: ["opaque-project"] }))[0]?.projectId, "opaque-project");
  assert.deepEqual(await read("task.needs_input", { projectIds: [remote.workspaceIdentity] }), []);
});

async function watch(t: TestContext) {
  const { read, publish } = await observe(t);
  const watchId = "watch";
  const store = createMemoryPullRequestWatchStore({ watches: [{
    ...local, watchId, workspaceKey: local.workspacePath, number: 12,
    repository: { host: "private.invalid", owner: "private-owner", repo: "private-repo" },
    title: "private-title", url: "private-url", headRefName: "private-branch", baseRefName: "main",
    reactions: { fixFailingCi: true, addressReviewComments: false, resolveMergeConflicts: true },
    autoMerge: { enabled: false, method: "merge" }, signals: emptyPullRequestWatchSignals(),
    createdAt: 1, updatedAt: 1, reviewCursor: 0,
  }] });
  const details: GitHubPullRequestDetails = {
    number: 12, title: "private-title", url: "private-url", state: "open", isDraft: false, author: null,
    headRefName: "private-branch", baseRefName: "main", headSha: "private-sha", baseSha: null,
    reviewDecision: null, mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", updatedAt: null,
  };
  const check: GitHubCheck = {
    state: "pending", name: "private-check", workflow: "private-workflow", link: null,
    startedAt: null, completedAt: null, description: null,
  };
  const state = { busy: false, reject: false, transfer: false, failRead: false, sent: 0 };
  const service = createPullRequestWatchService({
    store, hostId: "owner", setTimer: () => ({ cancel() {} }),
    reportMcpTransition: createMcpTaskReporter(publish, { getTaskMeta: async () => local }),
    tasks: {
      getActivity: async () => state.busy ? "busy" : "idle",
      async sendFollowUp() { if (state.reject) throw new Error("private-refusal"); state.sent++; },
    },
    github: {
      async getPullRequestDetails() {
        if (state.transfer) await store.mutate(({ watches }) => {
          watches[0]!.lease = { hostId: "other", expiresAt: Date.now() + 10000 };
        });
        if (state.failRead) return { ok: false, error: { code: "failed", message: "private-failure" } };
        return { ok: true, value: details };
      },
      getChecks: async () => ({ ok: true, value: [check] }),
      getReviewComments: async () => ({ ok: true, value: [] }),
      getStatus: async () => assert.fail("Unexpected repository lookup"),
      getFailedRunLog: async () => assert.fail("Unexpected log read"),
      mergePullRequest: async () => assert.fail("Unexpected merge"),
    },
  });
  t.after(() => service.dispose());
  const reasons = async () => (await read("pr.watch_wake")).map((event) => {
    assert.ok("watchId" in event && event.watchId === watchId && event.pullRequestNumber === 12);
    return event.reason;
  });
  return { service, state, check, details, reasons, watchId };
}

test("the leased watch reports a snooze, each accepted reaction and one terminal change", async (t) => {
  const { service, state, check, details, reasons, watchId } = await watch(t);
  await service.tick();
  assert.ok((await service.snoozeWatch({ watchId })).ok);
  await service.tick();
  assert.deepEqual(await reasons(), []);
  check.state = "fail";
  await service.tick();
  await service.tick();
  assert.deepEqual(await reasons(), ["snooze"]);
  assert.equal(state.sent, 0);
  state.busy = true;
  await service.resumeWatch({ watchId });
  assert.deepEqual(await reasons(), ["snooze"]);
  state.busy = false;
  await service.tick();
  await service.tick();
  details.mergeable = "CONFLICTING";
  await service.tick();
  assert.equal(state.sent, 2);
  assert.ok((await service.snoozeWatch({ watchId })).ok);
  details.state = "merged";
  await service.tick();
  await service.tick();
  await service.clearSnooze({ watchId });
  assert.deepEqual(await reasons(), ["snooze", "ci", "conflict", "merged"]);
});

test("stale leases and refused follow-ups produce no wake, a failed read produces a redacted pause", async (t) => {
  const stale = await watch(t);
  stale.state.transfer = true;
  stale.details.state = "closed";
  await stale.service.tick();
  assert.deepEqual(await stale.reasons(), []);
  const failed = await watch(t);
  failed.state.reject = true;
  failed.check.state = "fail";
  await failed.service.tick();
  assert.deepEqual(await failed.reasons(), []);
  const unreadable = await watch(t);
  unreadable.state.failRead = true;
  await unreadable.service.tick();
  await unreadable.service.tick();
  assert.deepEqual(await unreadable.reasons(), ["error"]);
});
