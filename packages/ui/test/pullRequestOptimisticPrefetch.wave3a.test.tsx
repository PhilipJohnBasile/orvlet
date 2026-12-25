import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IGitService, IPullRequestWatchService, IServiceAccessor } from "@orvlet/services";
import type {
  GitHubCheck,
  GitHubPullRequest,
  GitHubReviewThread,
  GitRepositorySummary,
} from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import {
  PullRequestPrefetchCache,
  buildPullRequestPrefetchKey,
  sharedPullRequestPrefetchCache,
} from "../src/git-action-menu/pullRequestPrefetchCache.js";
import { PullRequestFollowUps } from "../src/git-action-menu/PullRequestFollowUpBar.js";
import { PullRequestEngagementPanel } from "../src/git-action-menu/PullRequestEngagementPanel.js";
import { PullRequestWatchControls } from "../src/pull-request-watch/PullRequestWatchControls.js";
import { usePullRequestWatchStore } from "../src/pull-request-watch/pullRequestWatchStore.js";
import { CrossProjectPullRequestsView } from "../src/settings/CrossProjectPullRequestsSection.js";
import { PullRequestStatusMenu } from "../src/v4/PullRequestStatusMenu.js";

const document = testDom.window.document;

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function makePullRequest(overrides: Partial<GitHubPullRequest> = {}): GitHubPullRequest {
  return {
    number: 42,
    title: "Wave 3A performance improvements",
    state: "open",
    isDraft: true,
    url: "https://github.com/acme/orvlet/pull/42",
    headRefName: "feat/wave3a",
    baseRefName: "main",
    headSha: "1111111111111111111111111111111111111111",
    mergeable: "mergeable",
    labels: ["bug", "perf"],
    body: "- [ ] Add benchmarks",
    ...overrides,
  };
}

function makeGitSummary(branchName = "feat/wave3a"): GitRepositorySummary {
  return {
    isRepository: true,
    headRefType: "branch",
    branchName,
    ahead: 0,
    behind: 0,
    staged: 0,
    unstaged: 0,
    untracked: 0,
    conflicted: 0,
    dirty: false,
  } as unknown as GitRepositorySummary;
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason?: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

test("PullRequestPrefetchCache enforces debounce cancel, in-flight dedup, TTL, LRU, and offlineMode", async () => {
  let now = 1_000;
  const cache = new PullRequestPrefetchCache<{ n: number }>({
    ttlMs: 500,
    maxEntries: 2,
    now: () => now,
  });

  // Cancel before debounce threshold -> 0 fetches.
  let cancelledCalls = 0;
  const cancel = cache.scheduleHoverPrefetch(
    buildPullRequestPrefetchKey("/repo", 1),
    async () => {
      cancelledCalls += 1;
      return { n: 1 };
    },
    { delayMs: 60 },
  );
  await sleep(20);
  cancel();
  await sleep(80);
  assert.equal(cancelledCalls, 0);

  // Offline mode -> 0 fetches for both prefetch and scheduleHoverPrefetch.
  let offlineCalls = 0;
  const offlineRes = await cache.prefetch(
    buildPullRequestPrefetchKey("/repo", 2),
    async () => {
      offlineCalls += 1;
      return { n: 2 };
    },
    { offlineMode: true },
  );
  assert.equal(offlineRes, undefined);
  cache.scheduleHoverPrefetch(
    buildPullRequestPrefetchKey("/repo", 2),
    async () => {
      offlineCalls += 1;
      return { n: 2 };
    },
    { delayMs: 10, offlineMode: true },
  );
  await sleep(30);
  assert.equal(offlineCalls, 0);

  // Concurrent in-flight deduplication.
  let fetchCount = 0;
  const gate = deferred<{ n: number }>();
  const keyA = buildPullRequestPrefetchKey("/repo", 10);
  const p1 = cache.prefetch(keyA, () => {
    fetchCount += 1;
    return gate.promise;
  });
  const p2 = cache.prefetch(keyA, () => {
    fetchCount += 1;
    return gate.promise;
  });
  assert.equal(cache.inFlightCount, 1);
  gate.resolve({ n: 10 });
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(fetchCount, 1);
  assert.deepEqual(r1, { n: 10 });
  assert.deepEqual(r2, { n: 10 });
  assert.equal(cache.inFlightCount, 0);

  // Cache hit within TTL; miss after TTL expiry.
  let postHitCalls = 0;
  const hit = await cache.prefetch(keyA, async () => {
    postHitCalls += 1;
    return { n: 99 };
  });
  assert.deepEqual(hit, { n: 10 });
  assert.equal(postHitCalls, 0);

  now += 600;
  assert.equal(cache.get(keyA), undefined);

  // LRU eviction (maxEntries = 2) with read promotion.
  const k1 = buildPullRequestPrefetchKey("/repo-a", 1);
  const k2 = buildPullRequestPrefetchKey("/repo-a", 2);
  const k3 = buildPullRequestPrefetchKey("/repo-b", 3);
  cache.set(k1, { n: 1 });
  cache.set(k2, { n: 2 });
  // Touch k1 so k2 becomes least-recently-used.
  assert.deepEqual(cache.get(k1), { n: 1 });
  cache.set(k3, { n: 3 });
  assert.equal(cache.size, 2);
  assert.equal(cache.get(k2), undefined);
  assert.deepEqual(cache.get(k1), { n: 1 });
  assert.deepEqual(cache.get(k3), { n: 3 });

  // Workspace invalidation removes only entries for that workspace.
  cache.invalidateWorkspace("/repo-a");
  assert.equal(cache.get(k1), undefined);
  assert.deepEqual(cache.get(k3), { n: 3 });
});

test("CrossProjectPullRequestsView hover prefetch cancels on fast leave, respects offlineMode, and shows prefetched checks", async () => {
  sharedPullRequestPrefetchCache.clear();
  const root = createRoot(document.getElementById("root")!);
  let checksCalls = 0;
  let detailsCalls = 0;
  const checks: GitHubCheck[] = [
    { name: "typecheck", state: "pass" },
    { name: "lint", state: "pass" },
  ];
  const gitService = {
    listPullRequests: async () => ({
      ok: true as const,
      value: [
        {
          number: 77,
          title: "Improve batching",
          state: "open" as const,
          author: "octo",
          updatedAt: "2026-11-20T12:00:00Z",
          url: "https://github.com/acme/orvlet/pull/77",
        },
      ],
    }),
    getPullRequestByNumber: async () => {
      detailsCalls += 1;
      return {
        ok: true as const,
        value: {
          ...makePullRequest({ number: 77, title: "Improve batching" }),
          comments: [],
          reviews: [],
        },
      };
    },
    getPullRequestChecks: async () => {
      checksCalls += 1;
      return { ok: true as const, value: checks };
    },
  };
  const projects = [
    { key: "proj-1", label: "Orvlet", workspacePath: "/tmp/orvlet-prefetch-test" },
  ];

  try {
    // 1. Offline mode suppresses hover prefetch completely.
    await act(async () => {
      root.render(
        <CrossProjectPullRequestsView
          projects={projects}
          gitService={gitService as never}
          onOpenExternal={() => {}}
          offlineMode={true}
        />,
      );
    });
    await act(async () => {
      await sleep(20);
    });
    const offlineRow = document.querySelector<HTMLLIElement>('li[data-project="proj-1"]');
    assert.ok(offlineRow);
    await act(async () => {
      offlineRow.dispatchEvent(new testDom.window.MouseEvent("mouseover", { bubbles: true }));
      await sleep(220);
    });
    assert.equal(checksCalls, 0);
    assert.equal(detailsCalls, 0);

    // 2. Online mode: leaving before 150ms cancels prefetch.
    await act(async () => {
      root.render(
        <CrossProjectPullRequestsView
          projects={projects}
          gitService={gitService as never}
          onOpenExternal={() => {}}
          offlineMode={false}
        />,
      );
    });
    const row = document.querySelector<HTMLLIElement>('li[data-project="proj-1"]')!;
    await act(async () => {
      row.dispatchEvent(new testDom.window.MouseEvent("mouseover", { bubbles: true }));
      await sleep(40);
      row.dispatchEvent(new testDom.window.MouseEvent("mouseout", { bubbles: true }));
      await sleep(200);
    });
    assert.equal(checksCalls, 0);
    assert.equal(detailsCalls, 0);

    // 3. Hovering past 150ms prefetches details + checks and renders summary pill.
    await act(async () => {
      row.dispatchEvent(new testDom.window.MouseEvent("mouseover", { bubbles: true }));
      await sleep(220);
    });
    assert.equal(checksCalls, 1);
    assert.equal(detailsCalls, 1);
    const pill = document.querySelector('[data-testid="cross-project-pr-prefetched-checks"]');
    assert.ok(pill);
    assert.equal(pill.textContent, "2 passing");
  } finally {
    await act(async () => root.unmount());
    sharedPullRequestPrefetchCache.clear();
  }
});

test("PullRequestStatusMenu hover prefetches branch PR bundle and serves open menu without redundant fetch", async () => {
  sharedPullRequestPrefetchCache.clear();
  const root = createRoot(document.getElementById("root")!);
  let statusCalls = 0;
  let prCalls = 0;
  let checksCalls = 0;
  const pr = makePullRequest({ number: 88, title: "Prefetched PR", isDraft: false });
  const gitService = {
    getGitHubStatus: async () => {
      statusCalls += 1;
      return {
        ok: true as const,
        value: {
          available: true,
          method: "gh" as const,
          repository: { owner: "acme", name: "orvlet" },
        },
      };
    },
    getPullRequest: async () => {
      prCalls += 1;
      return { ok: true as const, value: pr };
    },
    getPullRequestChecks: async () => {
      checksCalls += 1;
      return {
        ok: true as const,
        value: [{ name: "ci", state: "pass" as const }],
      };
    },
  } as unknown as IGitService;

  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
          <OrvletIntlProvider>
            <PullRequestStatusMenu
              workspacePath="/tmp/repo-status-menu"
              gitSummary={makeGitSummary("feat/prefetch")}
              offlineMode={false}
            />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });
    const trigger = document.querySelector<HTMLButtonElement>(
      '[data-testid="pull-request-status-button"]',
    );
    assert.ok(trigger);

    await act(async () => {
      trigger.dispatchEvent(new testDom.window.MouseEvent("mouseover", { bubbles: true }));
      await sleep(220);
    });
    assert.equal(statusCalls, 1);
    assert.equal(prCalls, 1);
    assert.equal(checksCalls, 1);

    // Opening the menu uses the cached bundle instead of fetching again.
    await act(async () => {
      trigger.click();
      await sleep(40);
    });
    assert.equal(prCalls, 1);
    assert.equal(checksCalls, 1);
    const titleEl = document.querySelector('[data-testid="pull-request-status-title"]');
    assert.ok(titleEl);
    assert.match(titleEl.textContent ?? "", /Prefetched PR/u);
  } finally {
    await act(async () => root.unmount());
    sharedPullRequestPrefetchCache.clear();
  }
});

test("PullRequestFollowUps applies optimistic Ready/Draft flip with pending indicator and rolls back with inline error on failure", async () => {
  const root = createRoot(document.getElementById("root")!);
  const gate = deferred<{ ok: true } | { ok: false; error: { code: "unknown"; message: string } }>();
  let changedCalls = 0;
  let draftCalls = 0;
  const gitService = {
    markPullRequestReady: () => gate.promise,
    markPullRequestDraft: async () => {
      draftCalls += 1;
      return { ok: true as const };
    },
  } as unknown as IGitService;

  const draftPr = makePullRequest({ isDraft: true, state: "open" });
  const sync = { branchName: "feat/wave3a", ahead: 0, behind: 0, published: true };

  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
          <OrvletIntlProvider>
            <PullRequestFollowUps
              workspacePath="/tmp/repo-followup"
              taskId="task-1"
              pullRequest={draftPr}
              sync={sync}
              onChanged={() => {
                changedCalls += 1;
              }}
            />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });

    const readyBtn = document.querySelector<HTMLButtonElement>('[data-testid="git-pr-action-ready"]');
    assert.ok(readyBtn);

    // Click Mark ready -> optimistic state flips immediately while RPC is in flight.
    await act(async () => {
      readyBtn.click();
    });
    const container = document.querySelector('[data-testid="git-pr-follow-ups"]');
    assert.equal(container?.getAttribute("data-optimistic-pending"), "true");
    // Optimistically flipped to non-draft: Mark ready disappears, Convert to draft appears (disabled while pending).
    assert.equal(document.querySelector('[data-testid="git-pr-action-ready"]'), null);
    const optimisticDraftBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="git-pr-action-draft"]',
    );
    assert.ok(optimisticDraftBtn);
    assert.equal(optimisticDraftBtn.disabled, true);

    // Reject -> deterministic rollback to draft + inline English alert.
    await act(async () => {
      gate.resolve({ ok: false, error: { code: "unknown", message: "Permission denied by GitHub." } });
      await sleep(10);
    });
    assert.equal(container?.getAttribute("data-optimistic-pending"), null);
    assert.ok(document.querySelector('[data-testid="git-pr-action-ready"]'));
    assert.equal(document.querySelector('[data-testid="git-pr-action-draft"]'), null);
    const errorEl = document.querySelector('[data-testid="git-pr-followup-error"]');
    assert.ok(errorEl);
    assert.equal(errorEl.getAttribute("role"), "alert");
    assert.equal(errorEl.textContent, "Permission denied by GitHub.");
    assert.equal(changedCalls, 0);

    // Now render ready PR and convert to draft successfully.
    const readyPr = makePullRequest({ isDraft: false, state: "open" });
    await act(async () => {
      root.render(
        <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
          <OrvletIntlProvider>
            <PullRequestFollowUps
              workspacePath="/tmp/repo-followup"
              taskId="task-1"
              pullRequest={readyPr}
              sync={sync}
              onChanged={() => {
                changedCalls += 1;
              }}
            />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });
    const convertBtn = document.querySelector<HTMLButtonElement>('[data-testid="git-pr-action-draft"]');
    assert.ok(convertBtn);
    await act(async () => {
      convertBtn.click();
      await sleep(10);
    });
    assert.equal(draftCalls, 1);
    assert.equal(changedCalls, 1);
    assert.equal(document.querySelector('[data-testid="git-pr-followup-error"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});

test("PullRequestEngagementPanel rolls back optimistic label removal and review-thread resolution on failure", async () => {
  const root = createRoot(document.getElementById("root")!);
  const labelGate = deferred<{ ok: false; error: { code: "unknown"; message: string } }>();
  const resolveGate = deferred<{ ok: false; error: { code: "unknown"; message: string } }>();
  const sampleThread: GitHubReviewThread = {
    id: "thread-1",
    isResolved: false,
    path: "src/app.ts",
    originalLine: 12,
    comment: {
      id: "101",
      author: "reviewer",
      body: "Please memoize this.",
      createdAt: "2026-11-20T12:00:00Z",
    },
  };

  const gitService = {
    listWaitingWorkflowRuns: async () => ({ ok: true as const, value: [] }),
    setPullRequestLabel: () => labelGate.promise,
    getReviewThreads: async () => ({
      ok: true as const,
      value: { threads: [sampleThread] },
    }),
    setReviewThreadResolved: () => resolveGate.promise,
  } as unknown as IGitService;

  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ gitService } as unknown as IServiceAccessor}>
          <OrvletIntlProvider>
            <PullRequestEngagementPanel
              workspacePath="/tmp/repo-engagement"
              number={42}
              labels={["bug", "perf"]}
              body=""
              onChanged={() => {}}
            />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });

    // Optimistic label removal.
    const removeBugBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="git-pr-label-remove-bug"]',
    );
    assert.ok(removeBugBtn);
    await act(async () => {
      removeBugBtn.click();
    });
    // Immediately gone optimistically while RPC is pending.
    assert.equal(document.querySelector('[data-testid="git-pr-label-remove-bug"]'), null);
    assert.equal(
      document.querySelector('[data-testid="git-pr-engagement"]')?.getAttribute("data-optimistic-pending"),
      "true",
    );

    // Failure restores label and displays inline error.
    await act(async () => {
      labelGate.resolve({ ok: false, error: { code: "unknown", message: "Label update rejected." } });
      await sleep(10);
    });
    assert.ok(document.querySelector('[data-testid="git-pr-label-remove-bug"]'));
    assert.equal(
      document.querySelector('[data-testid="git-pr-engagement-error"]')?.textContent,
      "Label update rejected.",
    );

    // Load review threads and test optimistic resolve + rollback.
    const loadThreadsBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="git-pr-threads-load"]',
    );
    assert.ok(loadThreadsBtn);
    await act(async () => {
      loadThreadsBtn.click();
      await sleep(10);
    });
    const resolveBtn = document.querySelector<HTMLButtonElement>(
      '[data-testid="git-pr-thread-resolve-0"]',
    );
    assert.ok(resolveBtn);
    assert.equal(resolveBtn.textContent?.trim(), "Resolve");

    await act(async () => {
      resolveBtn.click();
    });
    // Optimistically flipped to Reopen while pending.
    assert.equal(
      document.querySelector('[data-testid="git-pr-thread-resolve-0"]')?.textContent?.trim(),
      "Reopen",
    );

    await act(async () => {
      resolveGate.resolve({
        ok: false,
        error: { code: "unknown", message: "Thread resolution failed." },
      });
      await sleep(10);
    });
    assert.equal(
      document.querySelector('[data-testid="git-pr-thread-resolve-0"]')?.textContent?.trim(),
      "Resolve",
    );
    assert.equal(
      document.querySelector('[data-testid="git-pr-engagement-error"]')?.textContent,
      "Thread resolution failed.",
    );
  } finally {
    await act(async () => root.unmount());
  }
});

test("PullRequestWatchControls optimistically toggles watch and rolls back with inline error on failure", async () => {
  const root = createRoot(document.getElementById("root")!);
  usePullRequestWatchStore.setState({ watches: {}, available: true });
  const gate = deferred<{ ok: false; error: { message: string } }>();
  const pullRequestWatchService = {
    setWatch: () => gate.promise,
    removeWatch: async () => undefined,
    updateWatch: async () => ({ ok: true as const }),
  } as unknown as IPullRequestWatchService;

  try {
    await act(async () => {
      root.render(
        <ServiceProvider services={{ pullRequestWatchService } as unknown as IServiceAccessor}>
          <OrvletIntlProvider>
            <PullRequestWatchControls
              workspacePath="/tmp/repo-watch"
              taskId="task-watch-1"
              number={42}
              prOpen={true}
            />
          </OrvletIntlProvider>
        </ServiceProvider>,
      );
    });

    const toggle = document.querySelector<HTMLButtonElement>('[data-testid="pr-watch-toggle"]');
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-checked"), "false");

    await act(async () => {
      toggle.click();
    });
    // Immediately flipped to checked with pending indicator.
    assert.equal(toggle.getAttribute("aria-checked"), "true");
    assert.equal(
      document.querySelector('[data-testid="pr-watch-controls"]')?.getAttribute("data-optimistic-pending"),
      "true",
    );

    // Reject -> deterministic rollback to unchecked + inline English alert.
    await act(async () => {
      gate.resolve({ ok: false, error: { message: "Watch storage unavailable." } });
      await sleep(10);
    });
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    assert.equal(
      document.querySelector('[data-testid="pr-watch-controls"]')?.getAttribute("data-optimistic-pending"),
      null,
    );
    const err = document.querySelector('[data-testid="pr-watch-error"]');
    assert.ok(err);
    assert.equal(err.getAttribute("role"), "alert");
    assert.equal(err.textContent, "Watch storage unavailable.");
  } finally {
    await act(async () => root.unmount());
    usePullRequestWatchStore.setState({ watches: {}, available: false });
  }
});
