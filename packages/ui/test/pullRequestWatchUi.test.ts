// specs/pull-request-watch.md "Derived status" labels and specs/automation-triggers.md editor parsing.
import assert from "node:assert/strict";
import test from "node:test";
import {
  emptyPullRequestWatchSignals,
  type PullRequestWatchView,
} from "@orvlet/shared";
import { describePullRequestWatch } from "../src/pull-request-watch/PullRequestWatchBadge.js";
import { findTaskWatch } from "../src/pull-request-watch/pullRequestWatchStore.js";
import {
  automationTriggerDraftOf,
  parseAutomationTriggerDraft,
} from "../src/settings/AutomationTriggerFields.js";
import { describeAutomationCardSchedule } from "../src/settings/automationCardSchedule.js";

function view(overrides: Partial<PullRequestWatchView> = {}): PullRequestWatchView {
  return {
    watchId: "w1",
    taskId: "t1",
    workspacePath: "/work/app",
    workspaceKey: "/work/app",
    repository: { host: "github.com", owner: "acme", repo: "app" },
    number: 12,
    url: "https://github.com/acme/app/pull/12",
    title: "Widgets",
    headRefName: "feature",
    baseRefName: "main",
    reactions: { fixFailingCi: true, addressReviewComments: true, resolveMergeConflicts: true },
    autoMerge: { enabled: false, method: "squash" },
    signals: emptyPullRequestWatchSignals(),
    reviewCursor: 0,
    createdAt: 1,
    updatedAt: 1,
    facts: null,
    status: "unknown",
    ownedByThisHost: true,
    leaseHeldElsewhere: false,
    ...overrides,
  };
}

test("watch labels explain missing facts and pauses", () => {
  assert.deepEqual(describePullRequestWatch(view()), { label: "Waiting for first check", paused: false });
  assert.deepEqual(describePullRequestWatch(view({ ownedByThisHost: false, leaseHeldElsewhere: true })), {
    label: "Watched in another window",
    paused: false,
  });
  assert.deepEqual(
    describePullRequestWatch(view({ paused: { reason: "error", message: "offline", at: 1 } })),
    { label: "Watch paused", paused: true },
  );
  assert.deepEqual(
    describePullRequestWatch(view({ status: "merged", paused: { reason: "merged", message: "merged", at: 1 } })),
    { label: "Merged", paused: false },
  );
  assert.deepEqual(
    describePullRequestWatch(view({ ownedByThisHost: false, paused: { reason: "merged", message: "merged", at: 1 } })),
    { label: "Merged", paused: false },
    "after a restart a merged watch still reads Merged",
  );
  assert.equal(describePullRequestWatch(view({ status: "ci-failing" })).label, "CI failing");
});

test("a task's watch is found by workspace identity and task id, not by path alone", () => {
  const watches = {
    a: view({ watchId: "a", workspaceKey: "remote:ssh:box:22:me:/work/app", taskId: "t1" }),
    b: view({ watchId: "b", workspaceKey: "/work/app", taskId: "t1" }),
  };
  assert.equal(findTaskWatch(watches, { workspacePath: "/work/app", taskId: "t1" })?.watchId, "b");
  assert.equal(
    findTaskWatch(watches, {
      workspacePath: "/work/app",
      workspaceIdentity: "remote:ssh:box:22:me:/work/app",
      taskId: "t1",
    })?.watchId,
    "a",
  );
  assert.equal(findTaskWatch(watches, { workspacePath: "/work/app", taskId: "t2" }), null);
});

test("the editor's trigger draft round-trips and reports problems in English", () => {
  assert.deepEqual(parseAutomationTriggerDraft(automationTriggerDraftOf(undefined)), { trigger: null, problem: null });
  const files = automationTriggerDraftOf({ kind: "file-changed", glob: "src/**", debounceSeconds: 9 });
  assert.deepEqual(parseAutomationTriggerDraft(files).trigger, { kind: "file-changed", glob: "src/**", debounceSeconds: 9 });
  assert.match(parseAutomationTriggerDraft({ ...files, debounceSeconds: "0" }).problem ?? "", /Wait for quiet/);
  assert.match(parseAutomationTriggerDraft({ ...files, glob: "../x" }).problem ?? "", /'\.\.'/);
  assert.deepEqual(parseAutomationTriggerDraft({ ...files, kind: "review-submitted" }).trigger, { kind: "review-submitted" });
  const intl = { formatMessage: ({ id }: { id: string }) => id };
  assert.equal(
    describeAutomationCardSchedule({ cronExpr: "", eventTrigger: { kind: "file-changed", glob: "src/**", debounceSeconds: 9 } }, intl as never),
    "When files change: src/**",
  );
});

test("the MCP event trigger draft round-trips and explains problems (specs/automation-triggers.md \"MCP events\")", () => {
  const trigger = { kind: "mcp-event" as const, serverUrl: "http://127.0.0.1:8123/mcp", event: "issue.created", arguments: { repo: "app" } };
  const draft = automationTriggerDraftOf(trigger);
  assert.equal(draft.argumentsJson, '{"repo":"app"}');
  assert.deepEqual(parseAutomationTriggerDraft(draft).trigger, trigger);
  assert.match(parseAutomationTriggerDraft({ ...draft, serverUrl: "https://mcp.example.com/mcp" }).problem ?? "", /on this computer/u);
  assert.match(parseAutomationTriggerDraft({ ...draft, argumentsJson: "{" }).problem ?? "", /JSON object/u);
});
