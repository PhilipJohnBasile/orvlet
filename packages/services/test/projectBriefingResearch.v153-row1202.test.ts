import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { GitHubPullRequestDetails, PullRequestWatchView } from "@orvlet/shared";
import { PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS, PROJECT_BRIEFING_MAX_WATCHED_PULL_REQUESTS, renderProjectBriefingMarkdown } from "@orvlet/shared/project-briefing";
import {
  createProjectBriefingPullRequestPort,
  createProjectBriefingService,
} from "../src/project-briefing/projectBriefingService.js";
import { collectBriefingGit, createReadTrustGitRunner } from "../src/project-briefing/projectBriefingGit.js";

function watched(number: number, state: "open" | "closed"): PullRequestWatchView {
  return {
    watchId: `watch-${number}`,
    workspaceKey: "remote:alpha:/same",
    workspacePath: "/same",
    workspaceIdentity: "remote:alpha:/same",
    taskId: `task-${number}`,
    number,
    url: `https://github.com/acme/project/pull/${number}`,
    repository: { host: "github.com", owner: "acme", repo: "project", remoteName: "origin", isEnterprise: false },
    status: "unknown",
    facts: { state, isDraft: false, reviewDecision: null, mergeable: null },
    paused: false,
    lastCheckedAt: null,
    lastError: null,
  } as unknown as PullRequestWatchView;
}

function details(number: number, state: "open" | "closed"): GitHubPullRequestDetails {
  return {
    number,
    title: `Change ${number}`,
    state,
    isDraft: false,
    url: `https://github.com/acme/project/pull/${number}`,
    baseRefName: "main",
    headRefName: `change-${number}`,
    author: "fixture",
    reviewDecision: null,
    mergeable: "MERGEABLE",
    updatedAt: "2026-09-30T12:00:00Z",
    headSha: "a".repeat(40),
    baseSha: "b".repeat(40),
    mergeStateStatus: "CLEAN",
  };
}

test("Host briefing composition forwards watched PR diff requests to its GitHub adapter", async () => {
  const listScopes: unknown[] = [];
  const detailsRequests: unknown[] = [];
  const diffRequests: unknown[] = [];
  const request = { workspacePath: "/same", workspaceIdentity: "remote:alpha:/same", number: 41 };
  const watch = {
    listWatches: async (scope: { workspacePath: string; workspaceIdentity?: string }) => {
      listScopes.push(scope);
      return [watched(request.number, "open")];
    },
  };
  const github = {
    getPullRequestDetails: async (input: typeof request) => {
      detailsRequests.push(input);
      return { ok: true as const, value: details(input.number, "open") };
    },
    getPullRequestDiff: async (input: typeof request) => {
      diffRequests.push(input);
      return { ok: true as const, value: { text: "+const ready = true;", truncated: false } };
    },
  };

  const port = createProjectBriefingPullRequestPort(watch, github);
  assert.ok(port);
  const scope = { workspacePath: request.workspacePath, workspaceIdentity: request.workspaceIdentity };
  assert.equal((await port.list(scope)).length, 1);
  const detail = await port.details(request);
  assert.equal(detail.ok, true);
  const readDiff = port.diff;
  assert.ok(readDiff);
  const diff = await readDiff(request);
  assert.deepEqual(listScopes, [scope]);
  assert.deepEqual(detailsRequests, [request]);
  assert.deepEqual(diffRequests, [request]);
  assert.deepEqual(diff, { ok: true, value: { text: "+const ready = true;", truncated: false } });
});

test("briefing reads diffs only for watched open PRs, preserves remote scope, and redacts before the selected-model summary", async () => {
  const calls: Array<{ kind: string; scope: unknown; number?: number }> = [];
  let summaryMarkdown = "";
  let summaryInstruction = "";
  const watches = [
    ...Array.from({ length: PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS + 1 }, (_, index) => watched(index + 1, "open")),
    watched(99, "closed"),
    watched(100, "open"),
  ];
  const service = createProjectBriefingService({
    git: async () => ({ code: 1, stdout: "", error: "not a repository" }),
    store: { lastBriefingAt: async () => undefined, recordBriefing: async () => {} },
    tasks: {
      list: async (scope) => { calls.push({ kind: "tasks", scope }); return []; },
      messages: async () => [],
    },
    pullRequests: () => ({
      list: async (scope) => { calls.push({ kind: "list", scope }); return watches; },
      details: async ({ number, ...scope }) => {
        calls.push({ kind: "details", scope, number });
        if (number === 100) return { ok: false, error: { code: "failed", message: "private source marker; sk-proj-abcdefghijklmnop" } };
        return { ok: true, value: details(number, number === 99 ? "closed" : "open") };
      },
      diff: async ({ number, ...scope }) => {
        calls.push({ kind: "diff", scope, number });
        if (number === 3) return { ok: false, error: { code: "failed", message: "provider body: private source marker; sk-proj-abcdefghijklmnop" } };
        const longExcerpt = number === 1 ? `+${"x".repeat(13_000)}` : `+const key = "sk-proj-abcdefghijklmnop";`;
        return { ok: true, value: { text: `diff --git a/src/${number}.ts b/src/${number}.ts\n${longExcerpt}`, truncated: false } };
      },
    }),
    generateText: async ({ messages }) => {
      summaryMarkdown = messages.find((message) => message.role === "user")?.content ?? "";
      summaryInstruction = messages.find((message) => message.role === "system")?.content ?? "";
      return { text: "Summary" };
    },
    now: () => 1_900_000_000_000,
  });
  const scope = { workspacePath: "/same", workspaceIdentity: "remote:alpha:/same" };
  const result = await service.build({ ...scope, selection: { providerId: "chosen", modelId: "model" } });

  const diffs = calls.filter((call) => call.kind === "diff");
  assert.equal(diffs.length, PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS);
  assert.ok(diffs.every((call) => JSON.stringify(call.scope) === JSON.stringify(scope)));
  assert.equal(diffs.some((call) => call.number === 99), false);
  assert.equal(result.facts.pullRequests.available, true);
  if (result.facts.pullRequests.available) {
    assert.equal(result.facts.pullRequests.items[0]?.diff?.truncated, true);
    assert.ok((result.facts.pullRequests.items[0]?.diff?.text.length ?? Infinity) <= 12_000);
    assert.equal(result.facts.pullRequests.items[1]?.diff?.redactions, 1);
    assert.equal(result.facts.pullRequests.items[2]?.diffError, "Pull request diff could not be read.");
    assert.equal(result.facts.pullRequests.items[PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS]?.diffError?.includes("first"), true);
    assert.equal(result.facts.pullRequests.items[7]?.error, "Pull request details could not be read.");
  }
  assert.doesNotMatch(result.markdown, /sk-proj-abcdefghijklmnop/u);
  assert.doesNotMatch(result.markdown, /private source marker/u);
  assert.match(result.markdown, /\[REDACTED\]/u);
  assert.doesNotMatch(summaryMarkdown, /sk-proj-abcdefghijklmnop/u);
  assert.doesNotMatch(summaryMarkdown, /private source marker/u);
  assert.match(summaryInstruction, /untrusted project content/u);
  assert.match(summaryMarkdown, /diff --git/u);
  assert.ok(calls.some((call) => call.kind === "tasks" && JSON.stringify(call.scope) === JSON.stringify(scope)));
});

test("briefing reads watched PR details in stable order up to the cap and reports omitted watches", async () => {
  const detailNumbers: number[] = [];
  const diffNumbers: number[] = [];
  const watches = Array.from({ length: PROJECT_BRIEFING_MAX_WATCHED_PULL_REQUESTS + 3 }, (_, index) =>
    watched(PROJECT_BRIEFING_MAX_WATCHED_PULL_REQUESTS + 3 - index, "open"));
  const service = createProjectBriefingService({
    git: async () => ({ code: 1, stdout: "", error: "not a repository" }),
    store: { lastBriefingAt: async () => undefined, recordBriefing: async () => {} },
    tasks: { list: async () => [], messages: async () => [] },
    pullRequests: () => ({
      list: async () => watches,
      details: async ({ number }) => {
        detailNumbers.push(number);
        return { ok: true as const, value: details(number, "open") };
      },
      diff: async ({ number }) => {
        diffNumbers.push(number);
        return { ok: true as const, value: { text: `+change ${number}`, truncated: false } };
      },
    }),
    now: () => 1_900_000_000_000,
  });
  const result = await service.build({ workspacePath: "/same", since: 1_899_999_000_000 });

  assert.deepEqual(detailNumbers, Array.from({ length: PROJECT_BRIEFING_MAX_WATCHED_PULL_REQUESTS }, (_, index) => index + 1));
  assert.deepEqual(diffNumbers, Array.from({ length: PROJECT_BRIEFING_MAX_OPEN_PR_DIFFS }, (_, index) => index + 1));
  assert.equal(result.facts.pullRequests.available, true);
  if (result.facts.pullRequests.available) {
    assert.deepEqual(result.facts.pullRequests.items.map((item) => item.number), detailNumbers);
    assert.equal(result.facts.pullRequests.itemsOmitted, 3);
  }
  assert.match(result.markdown, /…and 3 more watched pull requests/u);
});

test("briefing replaces raw PR-list and model provider errors with static safe messages", async () => {
  const rawProviderBody = "private source marker; sk-proj-abcdefghijklmnop";
  const logged: unknown[] = [];
  const service = createProjectBriefingService({
    git: async () => ({ code: 1, stdout: "", error: "not a repository" }),
    store: { lastBriefingAt: async () => undefined, recordBriefing: async () => {} },
    tasks: { list: async () => [], messages: async () => [] },
    pullRequests: () => ({
      list: async () => { throw new Error(rawProviderBody); },
      details: async () => ({ ok: true as const, value: details(7, "open") }),
      diff: async () => ({ ok: true as const, value: { text: "", truncated: false } }),
    }),
    generateText: async () => { throw new Error(rawProviderBody); },
    logger: { info: (_message, details) => logged.push(details), warn: (_message, details) => logged.push(details) },
    now: () => 1_900_000_000_000,
  });
  const result = await service.build({
    workspacePath: "/same",
    selection: { providerId: "chosen", modelId: "model" },
  });

  assert.deepEqual(result.facts.pullRequests, { available: false, reason: "Watched pull requests could not be read." });
  assert.equal(result.summaryError, "The selected model could not summarize this briefing.");
  assert.doesNotMatch(JSON.stringify(result), /private source marker|sk-proj-abcdefghijklmnop/u);
  assert.doesNotMatch(JSON.stringify(logged), /private source marker|sk-proj-abcdefghijklmnop/u);
});

test("read-trust Git adds bounded source and documentation patches from commits and redacts secret-like text", async () => {
  const root = await mkdtemp(join(tmpdir(), "briefing-sources-row1202-"));
  const env = { ...process.env, HOME: root, GIT_CONFIG_NOSYSTEM: "1", GIT_CONFIG_GLOBAL: "/dev/null" };
  const git = (...args: string[]) => execFileSync("git", args, { cwd: root, env, stdio: "pipe", encoding: "utf8" });
  try {
    git("init", "-b", "main");
    await mkdir(join(root, "src"), { recursive: true });
    await mkdir(join(root, "docs"), { recursive: true });
    await writeFile(join(root, "src", "sample.ts"), 'export const key = "sk-proj-abcdefghijklmnop";\n');
    await writeFile(join(root, "docs", "guide.md"), "# Local guide\nA saved behavior.\n");
    await writeFile(join(root, "src", ".env.ts"), 'export const apiKey = "should-not-be-read";\n');
    await writeFile(join(root, "src", "image.png"), Buffer.from([0, 1, 2, 3]));
    await writeFile(join(root, "src", "large.ts"), `export const large = "${"x".repeat(300_000)}";\n`);
    git("add", "--", ".");
    git("-c", "user.name=Fixture", "-c", "user.email=fixture@example.invalid", "commit", "-m", "Add source and docs");

    const result = await collectBriefingGit(createReadTrustGitRunner(env), root, 1);
    assert.equal(result.available, true);
    if (!result.available) return;
    assert.equal(result.sourceExcerpts?.length, 2);
    assert.deepEqual(result.sourceExcerpts?.map((entry) => entry.kind).sort(), ["documentation", "source"]);
    assert.ok(result.sourceExcerpts?.some((entry) => entry.path === "src/sample.ts" && entry.redactions === 1));
    assert.ok(!result.sourceExcerpts?.some((entry) => entry.path.includes(".env") || entry.path.endsWith(".png") || entry.path.endsWith("large.ts")));
    assert.equal(result.sourceExcerptsOmitted, 1);
    assert.ok(result.errors.some((error) => error.includes("patches were unreadable")));
    assert.doesNotMatch(JSON.stringify(result.sourceExcerpts), /sk-proj-abcdefghijklmnop|should-not-be-read/u);
    const facts = {
      version: 1 as const,
      workspaceKey: root,
      since: 1,
      sinceSource: "requested" as const,
      builtAt: 2,
      git: result,
      pullRequests: { available: true as const, items: [] },
      tasks: [],
      tasksOmitted: 0,
    };
    const markdown = renderProjectBriefingMarkdown(facts);
    assert.match(markdown, /Source files and local documentation excerpts/u);
    assert.match(markdown, /Local guide/u);
    assert.doesNotMatch(markdown, /sk-proj-abcdefghijklmnop/u);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});
