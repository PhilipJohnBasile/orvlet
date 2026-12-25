// Run with: pnpm exec tsx --tsconfig packages/services/tsconfig.json --test packages/services/test/prCiMcpService.test.ts
// Behavior tests for the 18-tool Agent PR, CI, Stack-Merge & Review-Guide MCP executor wired
// directly to Orvlet's real mergePullRequestStack, createReviewGuideService,
// createLinkedPullRequestService, and createPullRequestWatchService (specs/agent-pr-ci-mcp-tools.md).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type {
  GitHubCheck,
  GitHubConversationComment,
  GitHubPullRequest,
  GitHubPullRequestDetails,
  GitHubResult,
  GitHubReviewThread,
  GitRepositorySummary,
} from "@orvlet/shared";
import { executePrCiMcpMethod, type PrCiGitPort, type PrCiMcpPorts } from "@orvlet/shared/pr-ci-mcp-executor";
import { PR_CI_SUBAGENT_WATCH_REFUSAL } from "@orvlet/shared/pr-ci-mcp";
import { mergePullRequestStack } from "../src/git/pullRequestStackMerge.js";
import { createLinkedPullRequestService } from "../src/git/linkedPullRequests.js";
import { createReviewGuideService } from "../src/git/reviewGuide.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createPullRequestWatchService } from "../src/pull-request-watch/pullRequestWatchService.js";
import { createPullRequestWatchStore } from "../src/pull-request-watch/pullRequestWatchStore.js";

const run = promisify(execFile);
const sh = async (cwd: string, ...args: string[]) =>
  (
    await run("git", args, {
      cwd,
      env: {
        ...process.env,
        GIT_AUTHOR_NAME: "T",
        GIT_AUTHOR_EMAIL: "t@example.invalid",
        GIT_COMMITTER_NAME: "T",
        GIT_COMMITTER_EMAIL: "t@example.invalid",
      },
    })
  ).stdout.trim();

const SHA_1 = "1111111111111111111111111111111111111111";
const SHA_2 = "2222222222222222222222222222222222222222";
const SHA_3 = "3333333333333333333333333333333333333333";
const SHA_AMBIG_A = "abcdef1111111111111111111111111111111111";
const SHA_AMBIG_B = "abcdef1222222222222222222222222222222222";

const ok = <T,>(value: T): GitHubResult<T> => ({ ok: true, value });

function buildFakePorts(options: {
  dataDir: string;
  prs?: Record<number, GitHubPullRequestDetails>;
  checks?: Record<number, GitHubCheck[]>;
  threads?: Record<number, GitHubReviewThread[]>;
  conversationComments?: Record<number, GitHubConversationComment[]>;
  diffs?: Record<number, string>;
  runLogs?: Record<string, string>;
  summary?: Partial<GitRepositorySummary>;
  currentBranchPr?: number | null;
  resolveThreadError?: string;
} = { dataDir: "" }) {
  const calls: string[] = [];
  const prs: Record<number, GitHubPullRequestDetails> = options.prs ?? {
    1: {
      number: 1,
      title: "Stack layer 1",
      body: "Layer 1 body",
      state: "open",
      isDraft: false,
      url: "https://github.com/acme/widgets/pull/1",
      baseRefName: "main",
      headRefName: "stack-1",
      author: "alice",
      reviewDecision: "APPROVED",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      updatedAt: "2026-11-20T10:00:00Z",
      headSha: SHA_1,
      baseSha: "0".repeat(40),
    },
    2: {
      number: 2,
      title: "Stack layer 2",
      body: "Layer 2 body",
      state: "open",
      isDraft: false,
      url: "https://github.com/acme/widgets/pull/2",
      baseRefName: "stack-1",
      headRefName: "stack-2",
      author: "alice",
      reviewDecision: "APPROVED",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      updatedAt: "2026-11-20T11:00:00Z",
      headSha: SHA_2,
      baseSha: SHA_1,
    },
    3: {
      number: 3,
      title: "Stack layer 3",
      body: "Layer 3 body",
      state: "open",
      isDraft: false,
      url: "https://github.com/acme/widgets/pull/3",
      baseRefName: "stack-2",
      headRefName: "stack-3",
      author: "alice",
      reviewDecision: "REVIEW_REQUIRED",
      mergeable: "MERGEABLE",
      mergeStateStatus: "CLEAN",
      updatedAt: "2026-11-20T12:00:00Z",
      headSha: SHA_3,
      baseSha: SHA_2,
    },
    9: {
      number: 9,
      title: "Merged PR",
      body: "",
      state: "merged",
      isDraft: false,
      url: "https://github.com/acme/widgets/pull/9",
      baseRefName: "main",
      headRefName: "done",
      author: "bob",
      reviewDecision: "APPROVED",
      mergeable: null,
      mergeStateStatus: null,
      updatedAt: "2026-11-19T12:00:00Z",
      headSha: SHA_3,
      baseSha: "0".repeat(40),
    },
  };
  const checksByPr: Record<number, GitHubCheck[]> = options.checks ?? {
    1: [{ name: "test", workflow: "CI", state: "pass", link: "https://github.com/acme/widgets/actions/runs/101/job/1", startedAt: null, completedAt: null, description: null }],
    2: [
      { name: "test", workflow: "CI", state: "pass", link: "https://github.com/acme/widgets/actions/runs/102/job/1", startedAt: null, completedAt: null, description: null },
      { name: "lint", workflow: "CI", state: "fail", link: "https://github.com/acme/widgets/actions/runs/202/job/9", startedAt: null, completedAt: null, description: "lint failed" },
    ],
  };

  const repo = { host: "github.com", owner: "acme", repo: "widgets", remoteName: "origin", isEnterprise: false };
  const linkedService = createLinkedPullRequestService(
    {
      readLinkedPullRequest: async ({ number, owner, repo: r, host }) => {
        const pr = prs[number];
        if (!pr) return { ok: false, error: { code: "not-found", message: `PR #${number} not found.` } };
        return ok({
          host: host ?? repo.host,
          owner: owner ?? repo.owner,
          repo: r ?? repo.repo,
          number: pr.number,
          url: pr.url,
          title: pr.title,
          headRefName: pr.headRefName,
          baseRefName: pr.baseRefName,
          state: pr.state,
        });
      },
    },
    { dataRoot: () => options.dataDir },
  );

  const watchStore = createPullRequestWatchStore(join(options.dataDir, "watches-v1.json"));
  const watchService = createPullRequestWatchService({
    store: watchStore,
    github: {
      getStatus: async () => ok({ method: "gh", ghInstalled: true, hasToken: false, repository: repo, branchName: "stack-2" }),
      getPullRequestDetails: async ({ number }) => (prs[number] ? ok(prs[number]!) : { ok: false, error: { code: "not-found", message: "not found" } }),
      getChecks: async ({ number }) => ok(checksByPr[number] ?? []),
      getReviewComments: async () => ok([]),
      getFailedRunLog: async () => ok(""),
      mergePullRequest: async ({ number }) => ok({ number }),
    },
    tasks: {
      getActivity: async () => "idle",
      sendFollowUp: async () => undefined,
    },
    setTimer: () => ({ cancel: () => undefined }),
  });

  const stackGithub = {
    getPullRequestDetails: async ({ number }: { number: number }) =>
      prs[number] ? ok(prs[number]!) : { ok: false as const, error: { code: "not-found" as const, message: "not found" } },
    getChecks: async ({ number }: { number: number }) =>
      ok((checksByPr[number] ?? []).filter((c) => c.state !== "fail")),
    mergePullRequest: async ({ number, method, headSha }: { number: number; method: string; headSha: string }) => {
      calls.push(`merge:${number}:${method}:${headSha}`);
      if (prs[number]) prs[number] = { ...prs[number]!, state: "merged" };
      return ok({ number });
    },
    retargetPullRequestBase: async ({ number, base }: { number: number; base: string }) => {
      calls.push(`retarget:${number}:${base}`);
      if (prs[number]) prs[number] = { ...prs[number]!, baseRefName: base };
      return ok({ number, base });
    },
    rebasePullRequestBranch: async ({ number }: { number: number }) => {
      calls.push(`rebase:${number}`);
      return ok({ number });
    },
  };

  const git: PrCiGitPort = {
    getGitHubStatus: async () => ok({ method: "gh", ghInstalled: true, hasToken: false, repository: repo, branchName: "stack-2" }),
    getRepositorySummary: async () => ({
      workspacePath: options.dataDir,
      repoRoot: options.dataDir,
      workspaceInRepoPath: "",
      autoRefreshWatchPaths: [],
      branchName: "feat/new",
      trackingBranchName: null,
      headRefType: "branch",
      ahead: 2,
      behind: 0,
      isDirty: false,
      isGitAvailable: true,
      isRepository: true,
      ...options.summary,
    }),
    push: async () => {
      calls.push("push");
      return {
        branchName: "feat/new",
        trackingBranchName: "origin/feat/new",
        remoteName: "origin",
        setUpstream: true,
        summary: {
          workspacePath: options.dataDir,
          repoRoot: options.dataDir,
          workspaceInRepoPath: "",
          autoRefreshWatchPaths: [],
          branchName: "feat/new",
          trackingBranchName: "origin/feat/new",
          headRefType: "branch",
          ahead: 0,
          behind: 0,
          isDirty: false,
          isGitAvailable: true,
          isRepository: true,
        },
      };
    },
    getPullRequest: async () => ok(options.currentBranchPr ? (prs[options.currentBranchPr] ?? null) : null),
    getPullRequestByNumber: async ({ number }) =>
      prs[number] ? ok(prs[number]!) : { ok: false, error: { code: "not-found", message: `PR #${number} not found` } },
    listPullRequests: async ({ state }) =>
      ok(
        Object.values(prs).filter((pr) => state === "all" || !state || pr.state === state) as GitHubPullRequest[],
      ),
    listPullRequestReviewInbox: async ({ filter }) => {
      calls.push(`inbox:${filter}`);
      return ok(
        Object.values(prs)
          .filter((pr) => pr.state === "open")
          .map((pr) => ({
            ...pr,
            headRepositoryNameWithOwner: "acme/widgets",
            baseRepositoryNameWithOwner: "acme/widgets",
          })),
      );
    },
    createPullRequest: async (req) => {
      calls.push(`create:${req.base}:${req.draft}:${req.title}`);
      const created: GitHubPullRequestDetails = {
        number: 42,
        title: req.title,
        body: req.body,
        state: "open",
        isDraft: req.draft,
        url: "https://github.com/acme/widgets/pull/42",
        baseRefName: req.base,
        headRefName: "feat/new",
        author: "alice",
        reviewDecision: null,
        mergeable: "MERGEABLE",
        mergeStateStatus: "CLEAN",
        updatedAt: "2026-11-20T13:00:00Z",
        headSha: SHA_1,
        baseSha: "0".repeat(40),
      };
      prs[42] = created;
      return ok(created);
    },
    updatePullRequest: async (req) => {
      calls.push(`update:${req.number}:${req.title}:${req.body}`);
      return ok({ number: req.number, title: req.title, body: req.body });
    },
    requestPullRequestReviewers: async (req) => {
      calls.push(`reviewers:${req.number}:${req.reviewers.join(",")}`);
      return ok({ number: req.number, reviewers: req.reviewers });
    },
    setPullRequestLabel: async (req) => {
      calls.push(`label:${req.number}:${req.present ? "+" : "-"}${req.label}`);
      return ok({ number: req.number, labels: [req.label] });
    },
    markPullRequestReady: async ({ number }) => {
      calls.push(`ready:${number}`);
      return ok({ number });
    },
    markPullRequestDraft: async ({ number }) => {
      calls.push(`draft:${number}`);
      return ok({ number });
    },
    reopenPullRequest: async ({ number }) => {
      calls.push(`reopen:${number}`);
      return ok({ number });
    },
    closePullRequests: async ({ numbers }) => {
      calls.push(`close:${numbers.join(",")}`);
      return ok(numbers.map((number) => ({ number, ok: true })));
    },
    commentOnPullRequest: async ({ number, body }) => {
      calls.push(`comment:${number}:${body}`);
      return ok({ id: 501 });
    },
    replyToReviewThread: async ({ number, threadId, body }) => {
      calls.push(`replyThread:${number}:${threadId}:${body}`);
      return ok({ id: "PRRC_1" });
    },
    replyToReviewComment: async ({ number, commentId, body }) => {
      calls.push(`replyComment:${number}:${commentId}:${body}`);
      return ok({ id: 502 });
    },
    setReviewThreadResolved: async ({ number, threadId, resolved }) => {
      calls.push(`resolveThread:${number}:${threadId}:${resolved}`);
      if (options.resolveThreadError) return { ok: false, error: { code: "failed", message: options.resolveThreadError } };
      return ok({ threadId, resolved });
    },
    submitPullRequestReview: async (req) => {
      calls.push(`review:${req.number}:${req.event}:${req.headSha}:${req.comments?.length ?? 0}`);
      return ok({ id: 777, state: req.event, url: null });
    },
    getMergeOptions: async () => ok({ methods: ["squash", "merge"], deleteBranchOnMerge: true }),
    mergePullRequest: async (req) => {
      calls.push(`mergeSingle:${req.number}:${req.method}:${req.headSha}`);
      if (prs[req.number]) prs[req.number] = { ...prs[req.number]!, state: "merged" };
      return ok({ number: req.number });
    },
    enablePullRequestAutoMerge: async (req) => {
      calls.push(`autoMerge:${req.number}:${req.method}:${req.headSha}${req.includeStack ? ":stack" : ""}`);
      return ok({ number: req.number });
    },
    mergePullRequestStack: (req) => mergePullRequestStack(stackGithub, req),
    getPullRequestChecks: async ({ number }) => ok(checksByPr[number] ?? []),
    getReviewThreads: async ({ number }) =>
      ok({
        number,
        title: prs[number]?.title ?? "",
        headCommit: prs[number]?.headSha ?? SHA_1,
        threads: options.threads?.[number] ?? [],
        truncated: false,
      }),
    getPullRequestConversationComments: async ({ number }) => ok(options.conversationComments?.[number] ?? []),
    getPullRequestDiff: async ({ number }) => ok({ text: options.diffs?.[number] ?? "", truncated: false }),
    getFailedWorkflowRunLog: async ({ runId }) => {
      calls.push(`runLog:${runId}`);
      const text = options.runLogs?.[runId];
      return text !== undefined ? ok(text) : { ok: false, error: { code: "not-found", message: "No log" } };
    },
    rerunWorkflowRun: async ({ runId, failedOnly }) => {
      calls.push(`rerun:${runId}:${failedOnly !== false ? "failed" : "all"}`);
      return ok({ runId });
    },
    getReviewGuide: async () => ({ guide: null, currentHeadSha: null, staleIds: [], headMoved: false }),
    getReviewGuideRun: async () => null,
    startReviewGuideRuns: async () => [],
    listLinkedPullRequests: (req) => linkedService.listLinkedPullRequests(req),
    linkPullRequest: (req) => linkedService.linkPullRequest(req),
    unlinkPullRequest: (req) => linkedService.unlinkPullRequest(req),
  };

  const ports: PrCiMcpPorts = {
    workspacePath: "/work/widgets",
    taskId: "task-1",
    git,
    watch: watchService,
  };
  return { ports, calls, prs, watchService };
}

test("pull_request_read defaults to compact summary+checks and paginates conversation and diff", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pr-ci-read-"));
  try {
    const bigDiff = Array.from({ length: 1200 }, (_, i) => `+const x${i} = "${"v".repeat(30)}";`).join("\n");
    const { ports, watchService } = buildFakePorts({
      dataDir: dir,
      threads: {
        2: [
          {
            id: "PRRT_open_1",
            isResolved: false,
            isOutdated: false,
            resolvedBy: null,
            path: "src/app.ts",
            line: 14,
            originalLine: 14,
            comment: { id: "10", author: "bob", body: "Please guard null.", url: "https://github.com/acme/widgets/pull/2#10", originalCommit: SHA_2 },
            comments: [{ id: "10", author: "bob", body: "Please guard null.", url: "https://github.com/acme/widgets/pull/2#10", createdAt: "2026-11-20T09:00:00Z", originalCommit: SHA_2 }],
          },
          {
            id: "PRRT_resolved_2",
            isResolved: true,
            isOutdated: true,
            resolvedBy: "alice",
            path: "src/old.ts",
            line: 2,
            originalLine: 2,
            comment: { id: "11", author: "carol", body: "Fixed", url: "https://github.com/acme/widgets/pull/2#11", originalCommit: SHA_2 },
          },
        ],
      },
      conversationComments: {
        2: [{ id: 90, author: "dave", body: "Looks promising", createdAt: "2026-11-20T10:00:00Z", url: "https://github.com/acme/widgets/pull/2#issuecomment-90" }],
      },
      diffs: { 2: bigDiff },
    });

    const compact = await executePrCiMcpMethod("pr.read", { number: 2 }, ports);
    assert.equal(compact.ok, true);
    if (!compact.ok) return;
    const c = compact.result as Record<string, unknown>;
    assert.equal(c.number, 2);
    assert.equal(c.headSha, SHA_2);
    assert.deepEqual(c.checks, { passed: 1, pending: 0, failed: ["CI / lint"] });
    assert.equal(c.unresolvedThreads, 1);
    assert.equal(c.body, undefined, "compact read omits full body");
    assert.equal(c.checkRuns, undefined, "compact read omits checkRuns");
    assert.equal(c.conversation, undefined);
    assert.equal(c.diff, undefined);

    const expanded = await executePrCiMcpMethod(
      "pr.read",
      { number: 2, sections: ["summary", "checks", "conversation", "diff"] },
      ports,
    );
    assert.equal(expanded.ok, true);
    if (!expanded.ok) return;
    const e = expanded.result as {
      body: string;
      checkRuns: GitHubCheck[];
      conversation: { reviewThreads: Array<{ id: string }>; comments: Array<{ id: string }> };
      diff: { patch: string; truncated: boolean; nextCursor: string | null };
    };
    assert.equal(e.body, "Layer 2 body");
    assert.equal(e.checkRuns.length, 2);
    assert.deepEqual(e.conversation.reviewThreads.map((t) => t.id), ["PRRT_open_1"]);
    assert.deepEqual(e.conversation.comments.map((cm) => cm.id), ["90"]);
    assert.equal(e.diff.truncated, true);
    assert.ok(e.diff.nextCursor);

    const diffPage2 = await executePrCiMcpMethod("pr.read", { number: 2, cursor: e.diff.nextCursor! }, ports);
    assert.equal(diffPage2.ok, true);
    if (diffPage2.ok) {
      const p2 = diffPage2.result as { diff: { patch: string; nextCursor: string | null }; conversation?: unknown };
      assert.equal(p2.conversation, undefined, "cursor continues only the diff section");
      assert.equal(`${e.diff.patch}${p2.diff.patch}`, bigDiff);
      assert.equal(p2.diff.nextCursor, null);
    }

    const withResolved = await executePrCiMcpMethod(
      "pr.read",
      { number: 2, sections: ["conversation"], includeResolved: true },
      ports,
    );
    assert.equal(withResolved.ok, true);
    if (withResolved.ok) {
      const conv = (withResolved.result as { conversation: { reviewThreads: Array<{ id: string }> } }).conversation;
      assert.deepEqual(conv.reviewThreads.map((t) => t.id), ["PRRT_open_1", "PRRT_resolved_2"]);
    }

    const badCursor = await executePrCiMcpMethod("pr.read", { number: 2, cursor: "bad!!!" }, ports);
    assert.equal(badCursor.ok, false);
    watchService.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pull_request_merge enforces exact/abbreviated expectedHeadSha, native stack auto-merge, auto-merge, and real stack merge", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pr-ci-merge-"));
  try {
    const { ports, calls, prs, watchService } = buildFakePorts({ dataDir: dir });

    const stackAuto = await executePrCiMcpMethod(
      "pr.merge",
      { number: 2, expectedHeadSha: SHA_2, stack: true, auto: true },
      ports,
    );
    assert.equal(stackAuto.ok, true);
    assert.match(calls[0] ?? "", /^autoMerge:2:.*:stack$/u);
    calls.length = 0;

    // Refuses moved head SHA.
    const moved = await executePrCiMcpMethod(
      "pr.merge",
      { number: 1, expectedHeadSha: SHA_2 },
      ports,
    );
    assert.equal(moved.ok, false);
    if (!moved.ok) assert.match(moved.error.message, /head moved/iu);
    assert.equal(calls.length, 0);

    // Refuses ambiguous abbreviated SHA against sibling/base SHAs.
    prs[2] = { ...prs[2]!, headSha: SHA_AMBIG_A, baseSha: SHA_AMBIG_B };
    const ambig = await executePrCiMcpMethod(
      "pr.merge",
      { number: 2, expectedHeadSha: "abcdef1" },
      ports,
    );
    assert.equal(ambig.ok, false);
    if (!ambig.ok) assert.match(ambig.error.message, /ambiguous/iu);
    prs[2] = { ...prs[2]!, headSha: SHA_2, baseSha: SHA_1 };

    // Auto-merge with unambiguous abbreviated SHA resolves full SHA.
    const autoMerged = await executePrCiMcpMethod(
      "pr.merge",
      { number: 1, expectedHeadSha: SHA_1.slice(0, 8), auto: true, method: "squash" },
      ports,
    );
    assert.equal(autoMerged.ok, true);
    if (autoMerged.ok) {
      assert.equal((autoMerged.result as { autoMergeEnabled: boolean; headSha: string }).autoMergeEnabled, true);
      assert.equal((autoMerged.result as { headSha: string }).headSha, SHA_1);
    }
    assert.deepEqual(calls, [`autoMerge:1:squash:${SHA_1}`]);

    // Real bottom-up GitHub stack merge via pullRequestStackMerge.ts!
    calls.length = 0;
    const stacked = await executePrCiMcpMethod(
      "pr.merge",
      { number: 2, expectedHeadSha: SHA_2.slice(0, 10), stack: true, method: "squash" },
      ports,
    );
    assert.equal(stacked.ok, true);
    if (stacked.ok) {
      const res = stacked.result as {
        state: string;
        headSha: string;
        stackResult: { complete: boolean; layers: Array<{ number: number; action: string }> };
      };
      assert.equal(res.state, "merged");
      assert.equal(res.headSha, SHA_2);
      assert.equal(res.stackResult.complete, true);
      assert.deepEqual(
        res.stackResult.layers.map((l) => [l.number, l.action]),
        [
          [1, "merged"],
          [2, "merged"],
          [3, "rebased"],
        ],
      );
    }
    assert.deepEqual(calls, [
      `merge:1:squash:${SHA_1}`,
      "retarget:2:main",
      `merge:2:squash:${SHA_2}`,
      "retarget:3:main",
      "rebase:3",
    ]);

    watchService.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("pull_request_create auto-pushes unpushed branch and links PR; update, respond, review, ci_logs, and ci_rerun work end-to-end", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pr-ci-mut-"));
  try {
    const { ports, calls, watchService } = buildFakePorts({
      dataDir: dir,
      runLogs: { "202": Array.from({ length: 10 }, (_, i) => `\u001b[31mfail line ${i + 1}\u001b[0m`).join("\n") },
      resolveThreadError: "GraphQL timeout",
    });

    const created = await executePrCiMcpMethod(
      "pr.create",
      { title: "Add feature", body: "Details", draft: true },
      ports,
    );
    assert.equal(created.ok, true);
    if (created.ok) {
      assert.equal((created.result as { created: boolean; pushed: boolean; number: number }).created, true);
      assert.equal((created.result as { pushed: boolean }).pushed, true);
      assert.equal((created.result as { number: number }).number, 42);
    }
    assert.deepEqual(calls.slice(0, 2), ["push", "create:main:true:Add feature"]);

    // PR #42 was automatically linked to task-1!
    const linked = await executePrCiMcpMethod("pr.links.list", {}, ports);
    assert.equal(linked.ok, true);
    if (linked.ok) {
      assert.deepEqual((linked.result as { pullRequests: Array<{ number: number }> }).pullRequests.map((p) => p.number), [42]);
    }

    calls.length = 0;
    const updated = await executePrCiMcpMethod(
      "pr.update",
      { number: 2, title: "New title", addLabels: ["bug"], removeLabels: ["wip"], requestReviewers: ["bob"], ready: false, state: "closed" },
      ports,
    );
    assert.equal(updated.ok, true);
    assert.deepEqual(calls, [
      "update:2:New title:Layer 2 body",
      "label:2:+bug",
      "label:2:-wip",
      "reviewers:2:bob",
      "draft:2",
      "close:2",
    ]);

    // Respond partial failure reports that reply succeeded so caller doesn't double-post.
    const respondFail = await executePrCiMcpMethod(
      "pr.respond",
      { number: 2, reviewThreadId: "PRRT_open_1", body: "Done", resolved: true },
      ports,
    );
    assert.equal(respondFail.ok, false);
    if (!respondFail.ok) assert.match(respondFail.error.message, /reply was posted.*Retry without body/iu);

    // Review maps side/verdict and pins to live headSha.
    calls.length = 0;
    const reviewed = await executePrCiMcpMethod(
      "pr.review",
      {
        number: 2,
        verdict: "request-changes",
        body: "Fix edge case",
        comments: [{ path: "src/app.ts", line: 10, startLine: 8, side: "old", body: "Check bounds" }],
      },
      ports,
    );
    assert.equal(reviewed.ok, true);
    assert.deepEqual(calls, [`review:2:REQUEST_CHANGES:${SHA_2}:1`]);

    // CI logs tail bounds + ANSI strip + rerun.
    calls.length = 0;
    const logs = await executePrCiMcpMethod("ci.logs", { number: 2, tailLines: 3 }, ports);
    assert.equal(logs.ok, true);
    if (logs.ok) {
      const checks = (logs.result as { checks: Array<{ name: string; log: string; truncated: boolean }> }).checks;
      assert.equal(checks.length, 1);
      assert.equal(checks[0]!.name, "CI / lint");
      assert.equal(checks[0]!.truncated, true);
      assert.equal(checks[0]!.log, "fail line 8\nfail line 9\nfail line 10");
    }

    const rerun = await executePrCiMcpMethod("ci.rerun", { number: 2 }, ports);
    assert.equal(rerun.ok, true);
    assert.deepEqual(calls, ["runLog:202", "rerun:202:failed"]);

    watchService.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("write_pull_request_guides joins in-flight same-head runs and read_pull_request_guide reports run state and stale flag", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-pr-ci-guides-")));
  try {
    const repoDir = join(base, "repo");
    await mkdir(repoDir);
    await mkdir(join(base, "tmp"));
    await sh(repoDir, "init", "-q", "-b", "main");
    await writeFile(join(repoDir, "a.ts"), "export const v = 1;\n");
    await sh(repoDir, "add", ".");
    await sh(repoDir, "commit", "-qm", "base");
    await sh(repoDir, "switch", "-q", "-c", "feature");
    await writeFile(join(repoDir, "a.ts"), "export const v = 2;\n");
    await sh(repoDir, "commit", "-qam", "change");
    await sh(repoDir, "switch", "-q", "main");

    let modelCalls = 0;
    let releaseModel!: () => void;
    const modelGate = new Promise<void>((resolve) => {
      releaseModel = resolve;
    });
    const repo = { host: "github.com", owner: "acme", repo: "widgets", remoteName: "origin", isEnterprise: false };
    const github = {
      getStatus: async () => ok({ method: "gh" as const, ghInstalled: true, hasToken: false, repository: repo, branchName: "main" }),
      getPullRequestDetails: async ({ number }: { number: number }) =>
        number === 1
          ? ok({
              number: 1,
              title: "Change v",
              headSha: await sh(repoDir, "rev-parse", "feature"),
              baseSha: await sh(repoDir, "rev-parse", "main"),
              mergeStateStatus: "CLEAN",
              baseRefName: "main",
              headRefName: "feature",
              state: "open",
              isDraft: false,
              url: "https://github.com/acme/widgets/pull/1",
              author: "alice",
              reviewDecision: null,
              mergeable: "MERGEABLE",
              updatedAt: "2026-11-20T00:00:00Z",
            } as GitHubPullRequestDetails)
          : { ok: false as const, error: { code: "not-found" as const, message: "not found" } },
      getPullRequestDiff: async () => ok({ text: await sh(repoDir, "diff", "main...feature"), truncated: false }),
      getReviewThreads: async () => ok({ number: 1, title: "Change v", headCommit: SHA_1, threads: [], truncated: false }),
      checkoutPullRequestHead: async ({ worktreePath }: { worktreePath: string }) => {
        await sh(worktreePath, "-c", "core.hooksPath=/dev/null", "checkout", "-q", "--detach", "feature");
        return ok({ headSha: await sh(worktreePath, "rev-parse", "HEAD") });
      },
    };
    const guideService = createReviewGuideService({
      git: createGitCommandProvider(),
      github: github as never,
      model: {
        resolveCurrentModel: async () => ({ providerId: "p", modelId: "m" }) as never,
        complete: async () => {
          modelCalls += 1;
          await modelGate;
          return JSON.stringify({
            summary: "Updates v to 2.",
            stops: [{ file: "a.ts", startLine: 1, endLine: 1, title: "Updated value", body: "Sets v=2." }],
            lookClosely: [],
            mechanical: [],
          });
        },
      },
      dataRoot: () => join(base, "data"),
      tempRoot: () => join(base, "tmp"),
    });

    const { ports, watchService } = buildFakePorts({ dataDir: join(base, "links") });
    ports.workspacePath = repoDir;
    ports.git.getGitHubStatus = github.getStatus;
    ports.git.getReviewGuide = (req) => guideService.getReviewGuide(req);
    ports.git.getReviewGuideRun = (req) => guideService.getReviewGuideRun(req);
    ports.git.startReviewGuideRuns = (req) => guideService.startReviewGuideRuns(req);

    // First call starts the run; second call for same head joins it as "running".
    const first = await executePrCiMcpMethod("pr.guides.write", { pullRequests: [{ number: 1 }, { number: 999 }] }, ports);
    assert.equal(first.ok, true);
    if (first.ok) {
      const guides = (first.result as { guides: Array<{ number: number; outcome: string }> }).guides;
      assert.deepEqual(guides.map((g) => [g.number, g.outcome]), [[1, "started"], [999, "failed"]]);
    }

    const second = await executePrCiMcpMethod("pr.guides.write", { pullRequests: [{ number: 1 }] }, ports);
    assert.equal(second.ok, true);
    if (second.ok) {
      const guides = (second.result as { guides: Array<{ number: number; outcome: string }> }).guides;
      assert.deepEqual(guides.map((g) => [g.number, g.outcome]), [[1, "running"]]);
    }

    // Read while running shows active run.
    const during = await executePrCiMcpMethod("pr.guides.read", { number: 1 }, ports);
    assert.equal(during.ok, true);
    if (during.ok) {
      const r = during.result as { guide: unknown; run: { status: string } | null; stale: boolean };
      assert.equal(r.guide, null);
      assert.equal(r.run?.status, "running");
      assert.equal(r.stale, false);
    }

    // Complete generation; wait until run clears.
    releaseModel();
    for (let i = 0; i < 50; i += 1) {
      const check = await guideService.getReviewGuideRun({ workspacePath: repoDir, number: 1 });
      if (check === null) break;
      await new Promise((r) => setTimeout(r, 20));
    }
    assert.equal(modelCalls, 1, "same-head join ran the model exactly once");

    const done = await executePrCiMcpMethod("pr.guides.read", { number: 1 }, ports);
    assert.equal(done.ok, true);
    if (done.ok) {
      const r = done.result as { guide: { summary: string } | null; run: unknown; stale: boolean };
      assert.equal(r.guide?.summary, "Updates v to 2.");
      assert.equal(r.run, null);
      assert.equal(r.stale, false);
    }

    // Move PR head -> stale becomes true!
    await sh(repoDir, "switch", "-q", "feature");
    await writeFile(join(repoDir, "a.ts"), "export const v = 3;\n");
    await sh(repoDir, "commit", "-qam", "bump");
    await sh(repoDir, "switch", "-q", "main");

    const moved = await executePrCiMcpMethod("pr.guides.read", { number: 1 }, ports);
    assert.equal(moved.ok, true);
    if (moved.ok) {
      const r = moved.result as { stale: boolean; staleIds: string[] };
      assert.equal(r.stale, true);
      assert.deepEqual(r.staleIds, ["stop-1"]);
    }
    watchService.dispose();
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});

test("thread PR links list bottom-to-top stacks, unlink by state, and watch refuses subagents and ended PRs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-pr-ci-links-"));
  try {
    const { ports, watchService } = buildFakePorts({ dataDir: dir });

    // Batch link with invalid URL reported cleanly.
    const batch = await executePrCiMcpMethod(
      "pr.linkBatch",
      {
        urls: [
          "https://github.com/acme/widgets/pull/1",
          "https://github.com/acme/widgets/pull/2",
          "https://github.com/acme/widgets/pull/9",
          "https://example.com/not-a-pr",
        ],
      },
      ports,
    );
    assert.equal(batch.ok, true);
    if (batch.ok) {
      const r = batch.result as { linkedCount: number; invalidUrls?: string[] };
      assert.equal(r.linkedCount, 3);
      assert.deepEqual(r.invalidUrls, ["https://example.com/not-a-pr"]);
    }

    // Subagent watch refusal (both callerRole and isSubagentTask).
    const subagentByRole = await executePrCiMcpMethod(
      "pr.watch",
      { number: 2, callerRole: "subagent" },
      ports,
    );
    assert.equal(subagentByRole.ok, false);
    if (!subagentByRole.ok) assert.equal(subagentByRole.error.message, PR_CI_SUBAGENT_WATCH_REFUSAL);

    const subagentByTask = await executePrCiMcpMethod(
      "pr.watch",
      { number: 2 },
      { ...ports, isSubagentTask: true },
    );
    assert.equal(subagentByTask.ok, false);
    if (!subagentByTask.ok) assert.equal(subagentByTask.error.message, PR_CI_SUBAGENT_WATCH_REFUSAL);

    // Watching an already-merged PR does not register a watch.
    const mergedWatch = await executePrCiMcpMethod("pr.watch", { number: 9 }, ports);
    assert.equal(mergedWatch.ok, true);
    if (mergedWatch.ok) {
      const r = mergedWatch.result as { watching: boolean; state?: string };
      assert.equal(r.watching, false);
      assert.equal(r.state, "merged");
    }

    // Watching an open PR succeeds and shows watching: true in list_thread_pull_requests with bottom-to-top stack chain.
    const watched = await executePrCiMcpMethod("pr.watch", { number: 2 }, ports);
    assert.equal(watched.ok, true);
    if (watched.ok) assert.equal((watched.result as { watching: boolean }).watching, true);

    const listed = await executePrCiMcpMethod("pr.links.list", {}, ports);
    assert.equal(listed.ok, true);
    if (listed.ok) {
      const r = listed.result as {
        pullRequests: Array<{ number: number; watching: boolean; stack: { position: number; size: number } | null }>;
        chains: Array<{ numbers: number[] }>;
      };
      assert.deepEqual(r.chains, [{ kind: "derived", numbers: [1, 2] }]);
      const pr2 = r.pullRequests.find((p) => p.number === 2);
      assert.equal(pr2?.watching, true);
      assert.deepEqual(pr2?.stack, { kind: "derived", position: 2, size: 2 });
    }

    // Unwatch keeps PR linked.
    const unwatched = await executePrCiMcpMethod("pr.unwatch", { number: 2 }, ports);
    assert.equal(unwatched.ok, true);
    if (unwatched.ok) {
      assert.deepEqual(
        { watching: (unwatched.result as { watching: boolean }).watching, wasWatching: (unwatched.result as { wasWatching: boolean }).wasWatching },
        { watching: false, wasWatching: true },
      );
    }

    // Unlink by state removes merged PR #9 and leaves open PRs #1, #2.
    const unlinkedByState = await executePrCiMcpMethod("pr.unlinkByState", { states: ["merged"] }, ports);
    assert.equal(unlinkedByState.ok, true);
    if (unlinkedByState.ok) {
      const r = unlinkedByState.result as { unlinkedCount: number; remaining: number };
      assert.equal(r.unlinkedCount, 1);
      assert.equal(r.remaining, 2);
    }

    // Idempotent single unlink returns wasLinked: false when already removed.
    const unlinkAgain = await executePrCiMcpMethod("pr.unlink", { number: 9 }, ports);
    assert.equal(unlinkAgain.ok, true);
    if (unlinkAgain.ok) assert.equal((unlinkAgain.result as { wasLinked: boolean }).wasLinked, false);

    watchService.dispose();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
