// Row 1752 (specs/pull-request-watch.md, "Fix in Checks"): on an open pull request with failing
// checks, Fix in Checks puts the Host's draft into this task's composer, unsent; without that
// task's composer it goes to the new-task draft. A PR without failing checks shows no action.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitHubCheck, GitHubPullRequest } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { GitPanePullRequest } from "../src/GitPanePullRequest.js";
import { onComposerQuote } from "../src/v4/composer/composerQuoteInsert.js";
import { useOrvletSessionStore } from "../src/store/orvletSessionStore.js";

const repository = { host: "github.com", owner: "octocat", repo: "Hello-World", remoteName: "origin", isEnterprise: false };
const pullRequest: GitHubPullRequest = {
  number: 42,
  title: "Parser fix",
  state: "open",
  isDraft: false,
  url: "https://github.com/octocat/Hello-World/pull/42",
  baseRefName: "main",
  headRefName: "fix-parser",
  author: "octocat",
  reviewDecision: null,
  mergeable: "MERGEABLE",
  updatedAt: null,
  headSha: "a".repeat(40),
};
const failing: GitHubCheck = {
  name: "unit",
  workflow: "CI",
  state: "fail",
  link: "https://github.com/octocat/Hello-World/actions/runs/22/job/2",
  startedAt: null,
  completedAt: null,
  description: "3 tests failed",
};
const DRAFT = "Fix the failing checks on pull request #42.\n\nFailing checks:\n- CI / unit: 3 tests failed";

async function renderSection(checks: GitHubCheck[]) {
  const draftRequests: unknown[] = [];
  const services = {
    // The pane's task-plan summary leases a workspace connection keyed by this object; it never calls it here.
    orvletAgentService: {
      async initializeConversationV4() {},
      async subscribeSessionsIndexV4() { return { ack: { subscriptionId: "index-1", mode: "snapshot", logEpoch: "epoch" } }; },
      async subscribeConversationV4() { return { ack: { subscriptionId: "conversation-1", mode: "snapshot", logEpoch: "epoch" } }; },
      async unsubscribeSessionsIndexV4() {},
      async unsubscribeConversationV4() {},
      onDynamicSessionsIndexFrame() { return () => ({ dispose() {} }); },
      onDynamicConversationFrame() { return () => ({ dispose() {} }); },
      onAgentRuntimeRestarted() { return { dispose() {} }; },
    },
    gitService: {
      getGitHubStatus: async () => ({ ok: true, value: { method: "gh", ghInstalled: true, hasToken: false, repository, branchName: "fix-parser" } }),
      getPullRequest: async () => ({ ok: true, value: pullRequest }),
      getPullRequestChecks: async () => ({ ok: true, value: checks }),
      getPullRequestComments: async () => ({ ok: true, value: [] }),
      getFailingChecksDraft: async (request: unknown) => {
        draftRequests.push(request);
        return { ok: true, value: { text: DRAFT, failingChecks: ["CI / unit"], logRuns: 1 } };
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <TabStoreProvider>
          <GitPanePullRequest workspacePath="/projects/hello" taskId="task-1" />
        </TabStoreProvider>
      </ServiceProvider>,
    ),
  );
  for (let i = 0; i < 20 && !container.querySelector('[data-testid="git-pr-details"]'); i++) {
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  }
  return { container, root, draftRequests };
}

test("row 1752: Fix in Checks appends the failing checks to this task's composer without sending", async () => {
  const { container, root, draftRequests } = await renderSection([failing]);
  const appended: string[] = [];
  // Stands in for the task's composer (useComposerV508 accepts quotes for its own session).
  const stop = onComposerQuote((request) => {
    if (request.targetSessionId !== "task-1" || request.workspaceKey !== "/projects/hello") return;
    request.accepted = true;
    appended.push(request.markdown);
  });
  try {
    const button = container.querySelector<HTMLButtonElement>('[data-testid="git-pr-fix-checks"]');
    assert.ok(button, "Fix in Checks is shown for a failing check");
    assert.equal(button.textContent?.trim(), "Fix in Checks");
    await act(async () => button.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    assert.deepEqual(draftRequests, [{ workspacePath: "/projects/hello", number: 42 }]);
    assert.deepEqual(appended, [DRAFT]);
  } finally {
    stop();
    await act(async () => root.unmount());
  }
});

test("row 1752: without the task's composer the draft goes to the new-task composer; no failure, no action", async () => {
  const { container, root } = await renderSection([failing]);
  try {
    const before = useOrvletSessionStore.getState().getWorkspaceState("/projects/hello").composerTextInsertVersion;
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="git-pr-fix-checks"]')!.click());
    await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
    const state = useOrvletSessionStore.getState().getWorkspaceState("/projects/hello");
    assert.equal(state.composerTextInsertVersion, before + 1);
    assert.equal(state.composerTextInsertRequest?.text, DRAFT);
    assert.equal(state.composerTextInsertRequest?.submit, undefined, "never sent");
  } finally {
    await act(async () => root.unmount());
  }
  const green = await renderSection([{ ...failing, state: "pass" }]);
  try {
    assert.ok(green.container.querySelector('[data-testid="git-pr-details"]'));
    assert.equal(green.container.querySelector('[data-testid="git-pr-fix-checks"]'), null);
  } finally {
    await act(async () => green.root.unmount());
  }
});
