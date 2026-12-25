import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IOrvletTaskService, IServiceAccessor } from "@orvlet/services";
import type {
  CrossSessionInboundPolicy,
  CrossSessionPendingMessage,
  ForgePullRequest,
  ForgeRepositoryInfo,
  GitHubCheck,
  GitHubPullRequest,
  GitLabMergeRequest,
  ReviewGuideRunState,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { PullRequestChecksList } from "../src/git-action-menu/PullRequestChecksList.js";
import { PullRequestEngagementPanel } from "../src/git-action-menu/PullRequestEngagementPanel.js";
import { MergePullRequestDialog } from "../src/git-action-menu/MergePullRequestDialog.js";
import { ReviewGuideDialog } from "../src/project-authoring/ReviewGuideDialog.js";
import { CheckoutPullRequestDialog } from "../src/project-authoring/CheckoutPullRequestDialog.js";
import { ForgePullRequestPanel } from "../src/ForgePullRequestPanel.js";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpg|jpeg|svg|webp|css)$/u.test(url)) {
      return { format: "module", shortCircuit: true, source: 'export default "";' };
    }
    return nextLoad(url, context);
  },
});

const { TaskIncomingMessagesPanel } = await import("../src/v4/SessionPane.js");

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const flush = (ms = 10) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });

function setValue(element: HTMLInputElement | HTMLTextAreaElement | HTMLSelectElement, value: string) {
  const proto =
    element instanceof testDom.window.HTMLTextAreaElement
      ? testDom.window.HTMLTextAreaElement.prototype
      : element instanceof testDom.window.HTMLSelectElement
        ? testDom.window.HTMLSelectElement.prototype
        : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(
    new testDom.window.Event(element instanceof testDom.window.HTMLSelectElement ? "change" : "input", { bubbles: true }),
  );
}

function activateRadix(element: HTMLElement) {
  element.focus();
  element.dispatchEvent(new testDom.window.PointerEvent("pointerdown", { bubbles: true, cancelable: true, button: 0, ctrlKey: false, pointerType: "mouse" }));
  element.dispatchEvent(new testDom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true, button: 0, ctrlKey: false }));
  element.dispatchEvent(new testDom.window.PointerEvent("pointerup", { bubbles: true, cancelable: true, button: 0, pointerType: "mouse" }));
  element.dispatchEvent(new testDom.window.MouseEvent("mouseup", { bubbles: true, cancelable: true, button: 0 }));
  element.click();
}

function wrapServices(services: unknown, node: React.ReactNode) {
  return (
    <PlatformProvider platform={{} as never}>
      <ServiceProvider services={services as IServiceAccessor}>
        <OrvletIntlProvider>
          <TabStoreProvider>{node}</TabStoreProvider>
        </OrvletIntlProvider>
      </ServiceProvider>
    </PlatformProvider>
  );
}

test("Cross-task inbox: shows untrusted held messages, enforces policy updates, resolves items, and drops stale task replies", async () => {
  const root = createRoot(document.getElementById("root")!);
  const taskALoad = deferred<CrossSessionPendingMessage[]>();
  const policies: CrossSessionInboundPolicy[] = [];
  const resolutions: Array<Record<string, unknown>> = [];
  let currentPolicy: CrossSessionInboundPolicy = "hold";
  const msgA: CrossSessionPendingMessage = {
    messageId: "msg-a1",
    fromTaskId: "task-sender",
    fromTaskTitle: "Planner task",
    content: "Please inspect src/index.ts",
    createdAt: 1_700_000_000_000,
  };
  const msgB: CrossSessionPendingMessage = {
    messageId: "msg-b1",
    fromTaskId: "task-other",
    fromTaskTitle: "Build task",
    content: "Build succeeded on main",
    createdAt: 1_700_000_010_000,
  };
  let indexedB = false;
  const policyRequests: string[] = [];
  let inboxListener: ((event: unknown) => void) | undefined;
  let visible: CrossSessionPendingMessage[] = [];
  const taskService = {
    onDynamicWorkspaceEvent: () => (listener: (event: unknown) => void) => {
      inboxListener = listener;
      return { dispose: () => { inboxListener = undefined; } };
    },
    getTaskMeta: async ({ taskId, forCrossSessionInbox }: { taskId: string; forCrossSessionInbox?: boolean }) => {
      assert.equal(forCrossSessionInbox, true);
      return taskId === "task-b" && !indexedB ? null : { taskId, workspacePath: "/repo", workspaceIdentity: "remote:ssh://dev/repo" };
    },
    getCrossSessionMessagePolicy: async ({ taskId }: { taskId: string }) => {
      policyRequests.push(taskId);
      return currentPolicy;
    },
    setCrossSessionMessagePolicy: async ({ policy }: { policy: CrossSessionInboundPolicy }) => {
      policies.push(policy);
      currentPolicy = policy;
    },
    listPendingCrossSessionMessages: async ({ taskId }: { taskId: string }) =>
      taskId === "task-a" ? taskALoad.promise : visible,
    resolvePendingCrossSessionMessage: async (params: Record<string, unknown>) => {
      resolutions.push(params);
      return params.decision === "accept" ? "accepted" : "refused";
    },
  } as unknown as IOrvletTaskService;

  try {
    await act(async () => {
      root.render(
        wrapServices(
          {},
          <TaskIncomingMessagesPanel
            orvletTaskService={taskService}
            workspacePath="/repo"
            workspaceIdentity="remote:ssh://dev/repo"
            remoteSessionId="rs-9"
            taskId="task-a"
            readOnly={false}
          />,
        ),
      );
    });
    // Switch quickly to task-b before task-a inbox finishes loading.
    await act(async () => {
      root.render(
        wrapServices(
          {},
          <TaskIncomingMessagesPanel
            orvletTaskService={taskService}
            workspacePath="/repo"
            workspaceIdentity="remote:ssh://dev/repo"
            remoteSessionId="rs-9"
            taskId="task-b"
            readOnly={false}
          />,
        ),
      );
    });
    await flush();
    await act(async () => { taskALoad.resolve([msgA]); });
    await flush();

    assert.deepEqual(policyRequests, ["task-a"], "never request policy for a provisional ID");
    assert.equal(document.querySelector('[data-testid="task-incoming-messages-toggle"]'), null);
    indexedB = true;
    const indexed = { type: "workspace_task_list_changed", workspacePath: "/repo", workspaceIdentity: "remote:ssh://dev/repo", taskId: "task-b" };
    await act(async () => inboxListener?.({ ...indexed, workspaceIdentity: "other-owner" }));
    await act(async () => inboxListener?.({ ...indexed, taskId: "task-c" }));
    await act(async () => inboxListener?.({ ...indexed, remoteSessionId: "other-session" }));
    assert.deepEqual(policyRequests, ["task-a"]);
    await act(async () => inboxListener?.({ ...indexed, taskId: undefined }));
    await flush();
    assert.deepEqual(policyRequests, ["task-a", "task-b"]);
    await act(async () => inboxListener?.(indexed));
    assert.equal(policyRequests.length, 2, "normal metadata traffic must not re-read the inbox");

    // Open incoming messages panel; only task-b's message may appear.
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="task-incoming-messages-toggle"]')!.click();
    });
    await flush();

    visible = [msgB];
    const changed = { type: "workspace_task_inbox_changed", workspacePath: "/repo", workspaceIdentity: "remote:ssh://dev/repo", remoteSessionId: "rs-9", taskId: "task-b" };
    await act(async () => inboxListener?.({ ...changed, workspaceIdentity: "other-owner" }));
    assert.equal(document.querySelector('[data-testid="cross-session-message-msg-b1"]'), null);
    await act(async () => inboxListener?.(changed));
    assert.ok(document.querySelector('[data-testid="cross-session-message-msg-b1"]'));
    assert.equal(document.querySelector('[data-testid="cross-session-message-msg-a1"]'), null);
    assert.match(document.querySelector('[data-testid="cross-session-sender-msg-b1"]')?.textContent ?? "", /Build task \(task-other\)/u);
    assert.match(document.querySelector('[data-testid="cross-session-untrusted-msg-b1"]')?.textContent ?? "", /Untrusted task content/u);

    const select = document.querySelector<HTMLButtonElement>('[data-testid="cross-session-policy-select"]')!;
    await act(async () =>
      select.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true })),
    );
    const acceptOption = [...document.querySelectorAll<HTMLElement>('[role="option"]')].find(
      (option) => option.textContent?.trim() === "Accept automatically",
    )!;
    await act(async () => acceptOption.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true })));
    await flush();
    assert.deepEqual(policies, ["accept"]);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="cross-session-accept-msg-b1"]')!.click();
    });
    await flush();
    assert.equal(resolutions.length, 1);
    assert.deepEqual(resolutions[0], {
      workspacePath: "/repo",
      workspaceIdentity: "remote:ssh://dev/repo",
      remoteSessionId: "rs-9",
      taskId: "task-b",
      messageId: "msg-b1",
      decision: "accept",
      expectedFromTaskId: "task-other",
      expectedContent: "Build succeeded on main",
    });

    for (const reason of ["task_archived", "auto_archive", "task_deleted"]) {
      indexedB = false;
      await act(async () => inboxListener?.({ ...indexed, reason }));
      await flush();
      assert.equal(document.querySelector('[data-testid="task-incoming-messages-toggle"]') === null, true, reason);
      indexedB = true;
      await act(async () => inboxListener?.({ ...indexed, reason: "task_unarchived" }));
      await flush();
      assert.ok(document.querySelector('[data-testid="task-incoming-messages-toggle"]'));
    }
  } finally {
    await act(async () => root.unmount());
  }
});

test("PR Checks: views failed Actions log, handles unavailable log error, and gates rerun behind confirmation", async () => {
  const root = createRoot(document.getElementById("root")!);
  const reruns: Array<{ runId: string; failedOnly?: boolean }> = [];
  let refreshed = 0;
  let logAvailable = true;
  const checks: GitHubCheck[] = [
    {
      name: "unit-tests",
      workflow: "CI",
      state: "fail",
      link: "https://github.com/octo/repo/actions/runs/987654/job/111",
      startedAt: null,
      completedAt: null,
      description: null,
    },
    { name: "lint", workflow: "CI", state: "pass", link: "https://github.com/octo/repo/actions/runs/987654/job/222", startedAt: null, completedAt: null, description: null },
  ];
  const services = {
    gitService: {
      getFailedWorkflowRunLog: async () =>
        logAvailable
          ? { ok: true as const, value: "Assertion failed at line 42" }
          : { ok: false as const, error: { code: "gh-not-installed" as const, message: "Failed-run logs need GitHub CLI." } },
      rerunWorkflowRun: async (params: { runId: string; failedOnly?: boolean }) => {
        reruns.push({ runId: params.runId, failedOnly: params.failedOnly });
        return { ok: true as const, value: { runId: params.runId } };
      },
    },
  };

  try {
    await act(async () => {
      root.render(
        wrapServices(
          services,
          <PullRequestChecksList
            workspacePath="/repo"
            checks={checks}
            summaryText="1 failing, 1 passing"
            pullRequestOpen
            failingCount={1}
            fixingChecks={false}
            onFixChecks={() => {}}
            onChanged={() => { refreshed += 1; }}
          />,
        ),
      );
    });

    // View failed log (success)
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="git-pr-check-log-987654"]')!.click();
    });
    await flush();
    assert.match(document.body.querySelector('[data-testid="git-pr-check-log-content"]')?.textContent ?? "", /Assertion failed at line 42/u);

    // Close dialog, test gh-not-installed error
    logAvailable = false;
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="git-pr-check-log-dialog"] button')!.click();
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="git-pr-check-log-987654"]')!.click();
    });
    await flush();
    assert.match(document.body.querySelector('[data-testid="git-pr-check-log-error"]')?.textContent ?? "", /Failed-run logs need GitHub CLI/u);

    // Rerun failed jobs: cancel does nothing, confirm calls rerunWorkflowRun({ failedOnly: true })
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="git-pr-check-rerun-987654"]')!.click();
    });
    assert.ok(useConfirmDialogStore.getState().pendingRequest);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
    await flush();
    assert.equal(reruns.length, 0);

    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="git-pr-check-rerun-987654"]')!.click();
    });
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await flush();
    assert.deepEqual(reruns, [{ runId: "987654", failedOnly: true }]);
    assert.equal(refreshed, 1);
  } finally {
    useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
  }
});

test("GitHub PR Conversation comments & Auto-Merge confirmation", async () => {
  const root = createRoot(document.getElementById("root")!);
  const comments = [{ id: 1, author: "alice", body: "Initial note", createdAt: "2026-11-22T10:00:00Z", url: "https://github.com/o/r/pull/9#issuecomment-1" }];
  const postedBodies: string[] = [];
  const autoMerges: Array<{ number: number; method: string; headSha: string }> = [];
  const pr: GitHubPullRequest = {
    number: 9, title: "Improve checks", state: "open", isDraft: false,
    url: "https://github.com/o/r/pull/9", baseRefName: "main", headRefName: "feat/checks",
    author: "octocat", reviewDecision: null, mergeable: "MERGEABLE", updatedAt: null,
    headSha: "b".repeat(40), body: "",
  };
  const services = {
    gitService: {
      listWaitingWorkflowRuns: async () => ({ ok: true as const, value: [] }),
      getPullRequestConversationComments: async () => ({ ok: true as const, value: [...comments] }),
      commentOnPullRequest: async ({ body }: { body: string }) => {
        postedBodies.push(body);
        comments.push({ id: 2, author: "bob", body, createdAt: "2026-11-22T11:00:00Z", url: "https://github.com/o/r/pull/9#issuecomment-2" });
        return { ok: true as const, value: { id: 2 } };
      },
      getMergeOptions: async () => ({ ok: true as const, value: { methods: ["squash", "merge"] as const, deleteBranchOnMerge: false } }),
      enablePullRequestAutoMerge: async (params: { number: number; method: string; headSha: string }) => {
        autoMerges.push({ number: params.number, method: params.method, headSha: params.headSha });
        return { ok: true as const, value: { number: params.number } };
      },
    },
  };

  try {
    await act(async () => {
      root.render(
        wrapServices(
          services,
          <div>
            <PullRequestEngagementPanel workspacePath="/repo" number={9} labels={[]} body="" onChanged={() => {}} />
            <MergePullRequestDialog open onOpenChange={() => {}} workspacePath="/repo" pullRequest={pr} onMerged={() => {}} />
          </div>,
        ),
      );
    });
    await flush();

    assert.match(document.querySelector('[data-testid="git-pr-conversation-list"]')?.textContent ?? "", /Initial note/u);
    const textarea = document.querySelector<HTMLTextAreaElement>('[data-testid="git-pr-conversation-input"]')!;
    await act(async () => setValue(textarea, "Looks good to me"));
    await act(async () => {
      document.querySelector<HTMLFormElement>('[data-testid="git-pr-conversation-form"]')!.requestSubmit();
    });
    await flush();
    assert.deepEqual(postedBodies, ["Looks good to me"]);
    assert.match(document.querySelector('[data-testid="git-pr-conversation-list"]')?.textContent ?? "", /Looks good to me/u);

    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="git-auto-merge-pr-button"]')!.click();
    });
    const confirmBox = document.body.querySelector('[data-testid="git-auto-merge-pr-confirm-box"]')?.textContent ?? "";
    assert.match(confirmBox, new RegExp("b".repeat(40), "u"));
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="git-auto-merge-pr-confirm"]')!.click();
    });
    await flush();
    assert.deepEqual(autoMerges, [{ number: 9, method: "squash", headSha: "b".repeat(40) }]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Batch review guides & per-PR run status + GitCafe restack + GitLab MR preview", async () => {
  const root = createRoot(document.getElementById("root")!);
  const prs: GitHubPullRequest[] = [
    { number: 11, title: "First PR", state: "open", isDraft: false, url: "https://github.com/o/r/pull/11", baseRefName: "main", headRefName: "pr-11", author: "a", reviewDecision: null, mergeable: null, updatedAt: null },
    { number: 12, title: "Second PR", state: "open", isDraft: false, url: "https://github.com/o/r/pull/12", baseRefName: "main", headRefName: "pr-12", author: "b", reviewDecision: null, mergeable: null, updatedAt: null },
  ];
  let pr11State: ReviewGuideRunState | null = { runId: "run-11", headSha: "c".repeat(40), status: "running", startedAt: 1 };
  const restackCalls: Array<{ stack: string; dryRun?: boolean }> = [];
  let viewedGitLab = 0;
  let checkedOut = 0;

  const forgePr: ForgePullRequest = {
    kind: "gitcafe", host: "git.cafe", number: 4, title: "Layer 2", body: "", state: "open", draft: false,
    url: "https://git.cafe/o/r/pulls/4", sourceBranch: "layer-2", targetBranch: "layer-1", author: "dora",
    reviewers: [], mergeable: true, headSha: "d".repeat(40), updatedAt: null,
  };
  const forgeInfo: ForgeRepositoryInfo = {
    kind: "gitcafe", host: "git.cafe", path: "o/r", capabilities: ["read", "merge", "restack"], status: null,
  };
  const mr: GitLabMergeRequest = {
    iid: 42, title: "GitLab fix", state: "open", isDraft: false,
    url: "https://gitlab.example.com/grp/proj/-/merge_requests/42",
    sourceBranch: "feat/mr", targetBranch: "main", author: "gina", updatedAt: null,
    headSha: "e".repeat(40), description: "MR preview without cloning",
  };

  const services = {
    gitService: {
      getReviewGuide: async () => ({ guide: null, currentHeadSha: "c".repeat(40), staleIds: [], headMoved: false }),
      getReviewGuideInstructions: async () => "",
      getReviewGuideRun: async ({ number }: { number: number }) => (number === 11 ? pr11State : null),
      listPullRequests: async () => ({ ok: true as const, value: prs }),
      startReviewGuides: async ({ numbers }: { numbers: number[] }) =>
        numbers.map((number) => ({ number, status: "written" as const, message: `Wrote #${number}` })),
      startReviewGuideRuns: async ({ numbers }: { numbers: number[] }) => {
        pr11State = { runId: "run-batch", headSha: "c".repeat(40), status: "running", startedAt: 2 };
        return numbers.map((number) => ({ number, outcome: "started" as const, headSha: "c".repeat(40), runId: "run-batch", detail: "Started" }));
      },
      forgeListPullRequests: async () => ({ ok: true as const, value: [forgePr] }),
      forgeGetPullRequest: async () => ({ ok: true as const, value: { pullRequest: forgePr, actions: ["read", "restack"] } }),
      forgeRestackStack: async (params: { stack: string; dryRun?: boolean }) => {
        restackCalls.push({ stack: params.stack, dryRun: params.dryRun });
        return { ok: true as const, value: { url: null, message: params.dryRun ? "Plan: restack layer-2" : "Restacked stack 4." } };
      },
      viewGitLabMergeRequestByUrl: async () => {
        viewedGitLab += 1;
        return { ok: true as const, value: mr };
      },
      startGitLabMergeRequestFromUrl: async () => {
        checkedOut += 1;
        throw new Error("Should not clone on preview");
      },
    },
  };

  try {
    // 1. Batch Review Guide dialog
    await act(async () => {
      root.render(wrapServices(services, <ReviewGuideDialog target={{ workspacePath: "/repo" }} number={11} onClose={() => {}} />));
    });
    await flush();
    assert.match(document.body.querySelector('[data-testid="review-guide-run-status"]')?.textContent ?? "", /Background review-guide run in progress/u);

    await act(async () => {
      activateRadix(document.body.querySelector<HTMLButtonElement>('[data-testid="review-guide-batch-tab"]')!);
    });
    await flush(30);
    assert.ok(document.body.querySelector('[data-testid="review-guide-batch-list"]'));
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="review-guide-batch-sync"]')!.click();
    });
    await flush();
    assert.match(document.body.querySelector('[data-testid="review-guide-batch-outcomes"]')?.textContent ?? "", /Wrote #11/u);
    await act(async () => {
      document.body.querySelector<HTMLButtonElement>('[data-testid="review-guide-batch-async"]')!.click();
    });
    await flush();
    assert.match(document.body.querySelector('[data-testid="review-guide-run-outcomes"]')?.textContent ?? "", /started/u);

    // 2. GitCafe Restack
    await act(async () => {
      root.render(wrapServices(services, <ForgePullRequestPanel workspacePath="/repo" info={forgeInfo} />));
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="forge-pr-row"]')!.click();
    });
    await flush();
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="forge-pr-restack"]')!.click();
    });
    await act(async () => {
      document.querySelector<HTMLButtonElement>('[data-testid="forge-pr-restack-dry-run"]')!.click();
    });
    await flush();
    assert.match(document.querySelector('[data-testid="forge-pr-restack-preview"]')?.textContent ?? "", /Plan: restack layer-2/u);
    await act(async () => {
      document.querySelector<HTMLFormElement>('[data-testid="forge-pr-restack-form"]')!.requestSubmit();
    });
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await flush();
    assert.deepEqual(restackCalls, [
      { stack: "4", dryRun: true },
      { stack: "4", dryRun: false },
    ]);

    // 3. GitLab MR preview without cloning
    await act(async () => {
      root.render(wrapServices(services, <CheckoutPullRequestDialog target={{ workspacePath: "/repo" }} onClose={() => {}} />));
    });
    await flush();
    const refInput = document.body.querySelector<HTMLInputElement>('[data-testid="checkout-pr-reference"]')!;
    await act(async () => setValue(refInput, "https://gitlab.example.com/grp/proj/-/merge_requests/42"));
    const viewBtn = document.body.querySelector<HTMLButtonElement>('[data-testid="checkout-pr-view"]')!;
    assert.equal(viewBtn.disabled, false);
    await act(async () => viewBtn.click());
    await flush();
    assert.equal(viewedGitLab, 1);
    assert.equal(checkedOut, 0);
    assert.match(document.body.querySelector('[data-testid="checkout-pr-gitlab-item"]')?.textContent ?? "", /!42/u);
    assert.match(document.body.querySelector('[data-testid="checkout-pr-gitlab-item-body"]')?.textContent ?? "", /MR preview without cloning/u);
  } finally {
    useConfirmDialogStore.getState().settleConfirmation(false);
    await act(async () => root.unmount());
  }
});
