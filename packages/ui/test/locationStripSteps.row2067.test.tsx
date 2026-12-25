// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/locationStripSteps.row2067.test.tsx
// Row 2067: every next step on the location strip runs from the user's click against the service.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitHubCheck, GitHubPullRequest, GitRepositorySummary, IPlatformService } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { WorkspaceLocationStrip } from "../src/location-strip/WorkspaceLocationStrip.js";
import { onComposerQuote } from "../src/v4/composer/composerQuoteInsert.js";

const repository = { host: "github.com", owner: "o", repo: "r", remoteName: "origin", isEnterprise: false };
const HEAD = "b".repeat(40);
function pr(over: Partial<GitHubPullRequest>): GitHubPullRequest {
  return {
    number: 7, title: "Parser fix", state: "open", isDraft: false, url: "https://github.com/o/r/pull/7",
    baseRefName: "main", headRefName: "fix", author: "o", reviewDecision: null, mergeable: "MERGEABLE",
    updatedAt: null, headSha: HEAD, ...over,
  };
}
function summary(over: Partial<GitRepositorySummary>): GitRepositorySummary {
  return {
    workspacePath: "/p", repoRoot: "/p", workspaceInRepoPath: "", autoRefreshWatchPaths: [], branchName: "fix",
    trackingBranchName: "origin/fix", headRefType: "branch", ahead: 0, behind: 0, isDirty: false,
    isGitAvailable: true, isRepository: true, ...over,
  };
}
const failing: GitHubCheck = { name: "unit", workflow: "CI", state: "fail", link: null, startedAt: null, completedAt: null, description: "x" };

async function mount(gitSummary: GitRepositorySummary, service: Record<string, unknown>) {
  // The strip reads settings through useSettings, which needs the platform and the
  // setting/broadcast/agent services the app always provides around it.
  const platform = {} as unknown as IPlatformService;
  const services = {
    broadcastService: {},
    orvletAgentService: {},
    settingService: { get: async () => ({}), update: async () => ({}) },
    gitService: {
      getGitHubStatus: async () => ({ ok: true, value: { method: "gh", ghInstalled: true, hasToken: false, repository, branchName: "fix" } }),
      getPullRequestChecks: async () => ({ ok: true, value: [] }),
      getPullRequestComments: async () => ({ ok: true, value: [] }),
      getRepositorySummary: async () => gitSummary,
      getBranchComparison: async () => ({ baseRef: "main", headRef: "fix", comparisonLabel: null, changes: [{} as never] }),
      ...service,
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let refreshes = 0;
  await act(async () =>
    root.render(
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <WorkspaceLocationStrip projectName="P" workspaceName="W" workspacePath="/p" taskId="t1" gitSummary={gitSummary} onRefreshGit={() => { refreshes++; }} />
        </ServiceProvider>
      </PlatformProvider>,
    ),
  );
  for (let i = 0; i < 20; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  return { container, root, refreshes: () => refreshes };
}
const click = async (container: HTMLElement, step: string) => {
  const button = container.querySelector<HTMLButtonElement>(`[data-location-step="${step}"]`);
  assert.ok(button, `step ${step} is offered`);
  await act(async () => button.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
};

test("row 2067: Sync pulls fast-forward only through the batch service, then refreshes", async () => {
  const calls: unknown[] = [];
  const { container, root, refreshes } = await mount(summary({ behind: 2 }), {
    getPullRequest: async () => ({ ok: true, value: null }),
    inspectBatchRepository: async (t: unknown) => { calls.push(["inspect", t]); return { repositoryId: "r1", stateHash: "h1" }; },
    runBatchRepository: async (r: unknown) => { calls.push(["run", r]); return { status: "completed", message: "Pulled." }; },
  });
  await click(container, "sync");
  assert.deepEqual(calls[0], ["inspect", { workspacePath: "/p", remoteName: "origin" }]);
  assert.deepEqual(calls[1], ["run", { workspacePath: "/p", remoteName: "origin", action: "pull", expectedRepositoryId: "r1", expectedStateHash: "h1" }]);
  assert.ok(refreshes() >= 1);
  await act(async () => root.unmount());
});

test("row 2067: the Pull request segment shows the number and Open PR opens the create confirmation", async () => {
  const { container, root } = await mount(summary({}), { getPullRequest: async () => ({ ok: true, value: null }) });
  assert.match(container.querySelector('[data-location-segment="pull-request"]')?.textContent ?? "", /No PR/);
  await click(container, "open-pr");
  assert.ok(testDom.window.document.querySelector('[data-testid="git-create-pr-dialog"]'));
  await act(async () => root.unmount());
});

test("row 2067: Fix with agent puts the failing checks in this task's composer, unsent", async () => {
  const appended: string[] = [];
  const stop = onComposerQuote((request) => { request.accepted = true; appended.push(request.markdown); });
  const { container, root } = await mount(summary({}), {
    getPullRequest: async () => ({ ok: true, value: pr({}) }),
    getPullRequestChecks: async () => ({ ok: true, value: [failing] }),
    getFailingChecksDraft: async () => ({ ok: true, value: { text: "FIX IT", failingChecks: ["CI / unit"], logRuns: 0 } }),
  });
  assert.match(container.querySelector('[data-location-segment="pull-request"]')?.textContent ?? "", /#7/);
  await click(container, "fix-with-agent");
  stop();
  assert.deepEqual(appended, ["FIX IT"]);
  await act(async () => root.unmount());
});

test("row 2067: Ready for review calls the service for the draft pull request", async () => {
  const calls: unknown[] = [];
  const { container, root } = await mount(summary({}), {
    getPullRequest: async () => ({ ok: true, value: pr({ isDraft: true }) }),
    markPullRequestReady: async (r: unknown) => { calls.push(r); return { ok: true, value: { number: 7 } }; },
  });
  await click(container, "ready-for-review");
  assert.deepEqual(calls, [{ workspacePath: "/p", number: 7 }]);
  await act(async () => root.unmount());
});

test("row 2067: Merge needs the confirmation dialog and sends the confirmed head and method", async () => {
  const calls: unknown[] = [];
  const { container, root } = await mount(summary({}), {
    getPullRequest: async () => ({ ok: true, value: pr({}) }),
    getPullRequestChecks: async () => ({ ok: true, value: [{ ...failing, state: "pass" }] }),
    mergePullRequest: async (r: unknown) => { calls.push(r); return { ok: true, value: { number: 7 } }; },
  });
  await click(container, "merge");
  assert.equal(calls.length, 0, "clicking Merge alone merges nothing");
  const confirm = testDom.window.document.querySelector<HTMLButtonElement>('[data-testid="location-strip-merge-confirm"]');
  assert.ok(confirm, "confirmation dialog is shown");
  await act(async () => confirm.click());
  await act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  assert.deepEqual(calls, [{ workspacePath: "/p", number: 7, method: "merge", headSha: HEAD, removeAgentCredits: false }]);
  await act(async () => root.unmount());
});
