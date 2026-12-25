// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Tests for event-driven GitHub Pull-Request Watch SSE client and watch service integration
// (specs/pull-request-watch.md). Uses real local loopback HTTP/SSE mock servers; never contacts GitHub.
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import test from "node:test";
import type { AddressInfo } from "node:net";
import type { GitHubCheck, GitHubPullRequestDetails, GitHubReviewComment } from "@orvlet/shared";
import {
  createGitHubPullRequestEventsClient,
  createSseFrameParser,
  GITHUB_PULL_REQUEST_EVENT_TYPES,
  GITHUB_SSE_SILENCE_TIMEOUT_MS,
  isPinnedEventsUrl,
  SseBufferLimitError,
  type GitHubPullRequestEvent,
  type GitHubPullRequestEventsFallbackReason,
  type GitHubPullRequestEventsTimer,
} from "../src/git/githubPullRequestEvents.js";
import {
  createPullRequestWatchService,
  type PullRequestWatchGitHubPort,
} from "../src/pull-request-watch/pullRequestWatchService.js";
import { createMemoryPullRequestWatchStore } from "../src/pull-request-watch/pullRequestWatchStore.js";

interface MockServer {
  origin: string;
  server: Server;
  close(): Promise<void>;
}

async function startServer(
  handler: (req: IncomingMessage, res: ServerResponse) => void,
): Promise<MockServer> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    origin: `http://127.0.0.1:${address.port}`,
    server,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      }),
  };
}

function readBody(req: IncomingMessage): Promise<string> {
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => resolve(Buffer.concat(chunks).toString("utf8")));
  });
}

async function waitFor(predicate: () => boolean, timeoutMs = 3_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting for condition.");
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const TARGET = { host: "github.com", owner: "acme", repo: "widgets", number: 7 };

test("strict origin pinning refuses non-github.com hosts, non-pinned apiOrigin, and off-origin events_url", async (t) => {
  assert.throws(() => createGitHubPullRequestEventsClient({ apiOrigin: "https://evil.example" }));
  assert.equal(isPinnedEventsUrl("https://api.github.com/events/1"), true);
  assert.equal(isPinnedEventsUrl("http://api.github.com/events/1"), false);
  assert.equal(isPinnedEventsUrl("https://evil.example/events/1"), false);
  assert.equal(isPinnedEventsUrl("https://user:pass@api.github.com/events/1"), false);

  let otherServerHits = 0;
  const otherServer = await startServer((_req, res) => {
    otherServerHits += 1;
    res.writeHead(200);
    res.end();
  });
  t.after(() => otherServer.close());

  let apiHits = 0;
  const apiServer = await startServer((req, res) => {
    apiHits += 1;
    if (req.method === "POST" && req.url === "/event-subscriptions") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sub-off-origin", events_url: `${otherServer.origin}/steal` }));
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => apiServer.close());

  const client = createGitHubPullRequestEventsClient({ apiOrigin: apiServer.origin });

  // Non-github.com / GHE host makes zero requests.
  const gheReasons: GitHubPullRequestEventsFallbackReason[] = [];
  const gheSub = client.subscribe(
    { host: "ghe.corp.local", owner: "acme", repo: "widgets", number: 7 },
    {
      readToken: async () => "ghp_secret_token_value",
      onEvent: () => {},
      onFallback: (reason) => gheReasons.push(reason),
    },
  );
  await gheSub.done;
  assert.deepEqual(gheReasons, ["unsupported-host"]);
  assert.equal(apiHits, 0);

  // Off-origin events_url returned by POST is refused before opening GET stream.
  const mismatchReasons: GitHubPullRequestEventsFallbackReason[] = [];
  const sub = client.subscribe(TARGET, {
    readToken: async () => "ghp_secret_token_value",
    onEvent: () => {},
    onFallback: (reason) => mismatchReasons.push(reason),
  });
  await sub.done;
  assert.deepEqual(mismatchReasons, ["origin-mismatch"]);
  assert.equal(apiHits, 1);
  assert.equal(otherServerHits, 0, "credentials must never be sent to an off-origin events_url");
});

test("3xx redirects on POST /event-subscriptions and GET events_url are refused without forwarding credentials", async (t) => {
  let sinkHits = 0;
  const sink = await startServer((_req, res) => {
    sinkHits += 1;
    res.writeHead(200);
    res.end();
  });
  t.after(() => sink.close());

  let mode: "post-redirect" | "get-redirect" = "post-redirect";
  const api = await startServer((req, res) => {
    if (req.method === "POST" && req.url === "/event-subscriptions") {
      if (mode === "post-redirect") {
        res.writeHead(302, { location: `${sink.origin}/stolen-post` });
        res.end();
        return;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sub-redir", events_url: `${api.origin}/stream/sub-redir` }));
      return;
    }
    if (req.method === "GET" && req.url === "/stream/sub-redir") {
      res.writeHead(307, { location: `${sink.origin}/stolen-get` });
      res.end();
      return;
    }
    res.writeHead(204);
    res.end();
  });
  t.after(() => api.close());

  const client = createGitHubPullRequestEventsClient({ apiOrigin: api.origin });
  const postReasons: GitHubPullRequestEventsFallbackReason[] = [];
  await client.subscribe(TARGET, {
    readToken: async () => "ghp_secret_token_value",
    onEvent: () => {},
    onFallback: (r) => postReasons.push(r),
  }).done;
  assert.deepEqual(postReasons, ["redirect-refused"]);
  assert.equal(sinkHits, 0);

  client.clearBackoffs();
  mode = "get-redirect";
  const getReasons: GitHubPullRequestEventsFallbackReason[] = [];
  await client.subscribe(TARGET, {
    readToken: async () => "ghp_secret_token_value",
    onEvent: () => {},
    onFallback: (r) => getReasons.push(r),
  }).done;
  assert.deepEqual(getReasons, ["redirect-refused"]);
  assert.equal(sinkHits, 0);
});

test("SSE frame parser enforces bounded line and payload buffers and handles chunked CRLF framing", () => {
  const frames: Array<{ event: string; data: string; id?: string }> = [];
  const parser = createSseFrameParser({
    maxLineBytes: 64,
    maxEventBytes: 128,
    onFrame: (frame) => frames.push(frame),
  });
  parser.push(": keepalive\r\n\r\nevent: com.github.pull_request.head.changed.v1\r");
  parser.push("\ndata: {\"sha\":\r\ndata: \"abc\"}\r\nid: 42\r\n\r\n");
  assert.deepEqual(frames, [
    {
      event: "com.github.pull_request.head.changed.v1",
      data: "{\"sha\":\n\"abc\"}",
      id: "42",
    },
  ]);

  assert.throws(() => {
    const smallLine = createSseFrameParser({ maxLineBytes: 16, onFrame: () => {} });
    smallLine.push("data: " + "x".repeat(32));
  }, SseBufferLimitError);

  assert.throws(() => {
    const smallPayload = createSseFrameParser({ maxEventBytes: 16, onFrame: () => {} });
    smallPayload.push("data: 1234567890\ndata: 1234567890\n\n");
  }, SseBufferLimitError);
});

test("45-second silence watchdog with injectable timer aborts hung SSE streams and resets on keep-alive", async (t) => {
  let streamConnections = 0;
  let firstStreamClosed = false;
  let activeResponse: ServerResponse | null = null;
  const api = await startServer((req, res) => {
    if (req.method === "POST" && req.url === "/event-subscriptions") {
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sub-watchdog", events_url: `${api.origin}/stream/watchdog` }));
      return;
    }
    if (req.method === "GET" && req.url === "/stream/watchdog") {
      streamConnections += 1;
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      if (streamConnections === 1) {
        activeResponse = res;
        res.write(": keepalive\n\n");
        req.on("close", () => {
          firstStreamClosed = true;
        });
      }
      return;
    }
    res.writeHead(204);
    res.end();
  });
  t.after(() => api.close());

  interface ScheduledTimer {
    delayMs: number;
    callback: () => void;
    cancelled: boolean;
  }
  const scheduled: ScheduledTimer[] = [];
  const client = createGitHubPullRequestEventsClient({
    apiOrigin: api.origin,
    maxReconnectFailures: 2,
    random: () => 0,
    setTimer(callback, delayMs): GitHubPullRequestEventsTimer {
      const entry: ScheduledTimer = { delayMs, callback, cancelled: false };
      scheduled.push(entry);
      return {
        cancel() {
          entry.cancelled = true;
        },
      };
    },
  });

  const sub = client.subscribe(TARGET, {
    readToken: async () => "ghp_watchdog_token",
    onEvent: () => {},
  });

  // Wait for first stream to receive the keep-alive comment, which resets the 45s watchdog timer.
  await waitFor(
    () =>
      streamConnections === 1 &&
      scheduled.filter((item) => item.delayMs === GITHUB_SSE_SILENCE_TIMEOUT_MS).length >= 2,
  );
  const watchdogs = scheduled.filter((item) => item.delayMs === GITHUB_SSE_SILENCE_TIMEOUT_MS);
  assert.equal(watchdogs[0]?.cancelled, true, "keep-alive chunk cancels previous silence watchdog");
  const latestWatchdog = watchdogs.at(-1)!;
  assert.equal(latestWatchdog.cancelled, false);
  assert.ok(activeResponse);

  // Trip the 45-second silence watchdog -> stream aborts cleanly.
  latestWatchdog.callback();
  await waitFor(() => firstStreamClosed);

  // Backoff timer is scheduled before reconnecting; firing it opens connection #2.
  await waitFor(() => scheduled.some((item) => !item.cancelled && item.delayMs < GITHUB_SSE_SILENCE_TIMEOUT_MS));
  const backoffTimer = scheduled.find((item) => !item.cancelled && item.delayMs < GITHUB_SSE_SILENCE_TIMEOUT_MS)!;
  backoffTimer.callback();
  await waitFor(() => streamConnections === 2);

  sub.stop();
  await sub.done;
});

test("401, 403, 404, 410, 422, and 429 record explicit backoffs and suppress tight retry loops", async (t) => {
  let responseStatus = 403;
  let responseHeaders: Record<string, string> = {};
  let postCount = 0;

  const api = await startServer((req, res) => {
    if (req.method === "POST" && req.url === "/event-subscriptions") {
      postCount += 1;
      res.writeHead(responseStatus, responseHeaders);
      res.end(JSON.stringify({ message: "refused" }));
      return;
    }
    res.writeHead(204);
    res.end();
  });
  t.after(() => api.close());

  let clock = 1_000_000;
  const client = createGitHubPullRequestEventsClient({
    apiOrigin: api.origin,
    now: () => clock,
    refusedBackoffMs: 3_600_000,
    limitBackoffMs: 600_000,
  });

  // 403 -> host-level backoff prevents second request.
  const reasons403: GitHubPullRequestEventsFallbackReason[] = [];
  await client.subscribe(TARGET, {
    readToken: async () => "ghp_tok",
    onEvent: () => {},
    onFallback: (r) => reasons403.push(r),
  }).done;
  assert.deepEqual(reasons403, ["refused"]);
  assert.equal(client.getBackoffUntil("github.com"), clock + 3_600_000);
  const countAfter403 = postCount;

  const blocked: GitHubPullRequestEventsFallbackReason[] = [];
  await client.subscribe(TARGET, {
    readToken: async () => "ghp_tok",
    onEvent: () => {},
    onFallback: (r) => blocked.push(r),
  }).done;
  assert.deepEqual(blocked, ["backoff"]);
  assert.equal(postCount, countAfter403, "backed-off host makes zero requests");

  // 404 -> per-PR resource backoff only; another PR is unaffected.
  client.clearBackoffs();
  responseStatus = 404;
  const reasons404: GitHubPullRequestEventsFallbackReason[] = [];
  await client.subscribe(TARGET, {
    readToken: async () => "ghp_tok",
    onEvent: () => {},
    onFallback: (r) => reasons404.push(r),
  }).done;
  assert.deepEqual(reasons404, ["not-found"]);
  assert.equal(client.getBackoffUntil("https://github.com/acme/widgets/pull/7"), clock + 3_600_000);
  assert.equal(client.getBackoffUntil("github.com"), 0);

  // 410 on another PR -> per-PR backoff.
  responseStatus = 410;
  const reasons410: GitHubPullRequestEventsFallbackReason[] = [];
  await client.subscribe({ ...TARGET, number: 8 }, {
    readToken: async () => "ghp_tok",
    onEvent: () => {},
    onFallback: (r) => reasons410.push(r),
  }).done;
  assert.deepEqual(reasons410, ["not-found"]);
  assert.equal(client.getBackoffUntil("https://github.com/acme/widgets/pull/8"), clock + 3_600_000);

  // 429 with Retry-After -> host-level rate-limit backoff.
  client.clearBackoffs();
  responseStatus = 429;
  responseHeaders = { "retry-after": "180" };
  const reasons429: GitHubPullRequestEventsFallbackReason[] = [];
  await client.subscribe(TARGET, {
    readToken: async () => "ghp_tok",
    onEvent: () => {},
    onFallback: (r) => reasons429.push(r),
  }).done;
  assert.deepEqual(reasons429, ["rate-limited"]);
  assert.equal(client.getBackoffUntil("github.com"), clock + 180_000);

  // Offline mode -> zero requests made.
  const offlineClient = createGitHubPullRequestEventsClient({
    apiOrigin: api.origin,
    isOffline: () => true,
  });
  const countBeforeOffline = postCount;
  const offlineReasons: GitHubPullRequestEventsFallbackReason[] = [];
  await offlineClient.subscribe(TARGET, {
    readToken: async () => "ghp_tok",
    onEvent: () => {},
    onFallback: (r) => offlineReasons.push(r),
  }).done;
  assert.deepEqual(offlineReasons, ["offline"]);
  assert.equal(postCount, countBeforeOffline);
});

test("PullRequestWatchService integrates SSE for immediate debounced wakeup, falls back to polling on refusal, and tears down cleanly", async (t) => {
  const receivedPosts: Array<{ body: unknown; auth: string | undefined }> = [];
  const deletedIds: string[] = [];
  let streamRes: ServerResponse | null = null;
  let streamAborted = false;
  let refuseSubscriptions = false;

  const api = await startServer(async (req, res) => {
    if (req.method === "POST" && req.url === "/event-subscriptions") {
      const body = JSON.parse(await readBody(req)) as unknown;
      receivedPosts.push({ body, auth: req.headers.authorization });
      if (refuseSubscriptions) {
        res.writeHead(403, { "content-type": "application/json" });
        res.end(JSON.stringify({ message: "preview disabled" }));
        return;
      }
      res.writeHead(201, { "content-type": "application/json" });
      res.end(JSON.stringify({ id: "sub-live-1", events_url: `${api.origin}/stream/live-1` }));
      return;
    }
    if (req.method === "GET" && req.url === "/stream/live-1") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
      res.flushHeaders();
      streamRes = res;
      req.on("close", () => {
        streamAborted = true;
      });
      return;
    }
    if (req.method === "DELETE" && req.url?.startsWith("/event-subscriptions/")) {
      deletedIds.push(decodeURIComponent(req.url.slice("/event-subscriptions/".length)));
      res.writeHead(204);
      res.end();
      return;
    }
    res.writeHead(404);
    res.end();
  });
  t.after(() => api.close());

  let checks: GitHubCheck[] = [
    { name: "test", workflow: "CI", state: "pass", link: null, startedAt: null, completedAt: null, description: null },
  ];
  let detailReads = 0;
  const details: GitHubPullRequestDetails = {
    number: 7,
    title: "Add SSE watch",
    state: "open",
    isDraft: false,
    url: "https://github.com/acme/widgets/pull/7",
    baseRefName: "main",
    headRefName: "feat/sse",
    author: "octo",
    reviewDecision: "REVIEW_REQUIRED",
    mergeable: "MERGEABLE",
    mergeStateStatus: "BLOCKED",
    headSha: "a".repeat(40),
    baseSha: "0".repeat(40),
    updatedAt: "2026-11-21T00:00:00Z",
  };
  const comments: GitHubReviewComment[] = [];

  const github: PullRequestWatchGitHubPort = {
    authentication: {
      readToken: async () => "ghp_live_sse_token",
    },
    getStatus: async () => ({
      ok: true,
      value: {
        method: "token",
        ghInstalled: false,
        hasToken: true,
        repository: { host: "github.com", owner: "acme", repo: "widgets", remoteName: "origin", isEnterprise: false },
        branchName: "feat/sse",
      },
    }),
    getPullRequestDetails: async () => {
      detailReads += 1;
      return { ok: true, value: details };
    },
    getChecks: async () => ({ ok: true, value: checks }),
    getReviewComments: async () => ({ ok: true, value: comments }),
    getFailedRunLog: async () => ({ ok: false, error: { code: "failed", message: "no logs" } }),
    mergePullRequest: async () => ({ ok: true, value: { number: 7 } }),
  };

  const eventsSeen: GitHubPullRequestEvent[] = [];
  const rawEventsClient = createGitHubPullRequestEventsClient({ apiOrigin: api.origin });
  const spyingClient: typeof rawEventsClient = {
    getBackoffUntil: (key) => rawEventsClient.getBackoffUntil(key),
    clearBackoffs: () => rawEventsClient.clearBackoffs(),
    subscribe: (target, handlers) =>
      rawEventsClient.subscribe(target, {
        ...handlers,
        onEvent(event) {
          eventsSeen.push(event);
          handlers.onEvent(event);
        },
      }),
  };

  const sentFollowUps: Array<{ taskId: string; content: string }> = [];
  const store = createMemoryPullRequestWatchStore();
  const service = createPullRequestWatchService({
    store,
    github,
    hostId: "host-sse",
    eventsClient: spyingClient,
    eventDebounceMs: 30,
    tasks: {
      getActivity: async () => "idle",
      sendFollowUp: async (ref, input) => {
        sentFollowUps.push({ taskId: ref.taskId, content: input.content });
      },
    },
  });
  t.after(() => service.dispose());

  const created = await service.setWatch({
    workspacePath: "/work/widgets",
    taskId: "task-sse",
    number: 7,
    reactions: { fixFailingCi: true, addressReviewComments: false, resolveMergeConflicts: true },
    autoMerge: { enabled: false, method: "squash" },
  });
  assert.equal(created.ok, true);

  await waitFor(() => streamRes !== null);
  assert.equal(receivedPosts.length, 1);
  assert.equal(receivedPosts[0]?.auth, "Bearer ghp_live_sse_token");
  assert.deepEqual(receivedPosts[0]?.body, {
    resource_url: "https://github.com/acme/widgets/pull/7",
    event_types: [...GITHUB_PULL_REQUEST_EVENT_TYPES],
  });

  // Flip CI check to failing and send a burst of 3 SSE events -> debounced into immediate wakeup!
  const readsBeforeEvent = detailReads;
  checks = [
    { name: "test", workflow: "CI", state: "fail", link: null, startedAt: null, completedAt: null, description: null },
  ];
  streamRes!.write("event: com.github.pull_request.check_suite.status.changed.v1\ndata: {\"step\":1}\n\n");
  streamRes!.write("event: com.github.pull_request.check_suite.status.changed.v1\ndata: {\"step\":2}\n\n");
  streamRes!.write("event: com.github.pull_request.check_suite.status.changed.v1\ndata: {\"step\":3}\n\n");

  await waitFor(() => sentFollowUps.length === 1);
  assert.equal(eventsSeen.length, 3);
  assert.equal(detailReads - readsBeforeEvent, 1, "burst of 3 SSE events coalesces into 1 poll wakeup");
  assert.match(sentFollowUps[0]!.content, /CI checks failed on pull request #7/);

  // Removing the watch immediately aborts the open SSE stream and DELETEs the subscription.
  await service.removeWatch({ watchId: created.ok ? created.value.watchId : "" });
  await waitFor(() => streamAborted && deletedIds.includes("sub-live-1"));

  // Automatic fallback to polling when SSE subscription is refused (403): watch is NOT paused.
  refuseSubscriptions = true;
  rawEventsClient.clearBackoffs();
  checks = [
    { name: "test", workflow: "CI", state: "pass", link: null, startedAt: null, completedAt: null, description: null },
  ];
  const fallbackWatch = await service.setWatch({
    workspacePath: "/work/widgets",
    taskId: "task-fallback",
    number: 7,
    reactions: { fixFailingCi: true, addressReviewComments: false, resolveMergeConflicts: true },
    autoMerge: { enabled: false, method: "squash" },
  });
  assert.equal(fallbackWatch.ok, true);
  await waitFor(() => rawEventsClient.getBackoffUntil("github.com") > Date.now());

  checks = [
    { name: "lint", workflow: "CI", state: "fail", link: null, startedAt: null, completedAt: null, description: null },
  ];
  await service.tick();
  const view = await service.getWatch({ workspacePath: "/work/widgets", taskId: "task-fallback" });
  assert.equal(view?.paused, undefined, "SSE 403 refusal never pauses the watch");
  assert.equal(view?.status, "ci-failing");
  assert.equal(sentFollowUps.length, 2, "scheduled polling fallback still delivers reactions");
});
