// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unit tests for GitLab MR lifecycle parity (specs/forge-files-worktree-dx.md):
// revertMergeRequest (direct + branch/MR fallback + conflict cleanup + unmerged refusal),
// resolveOverviewDiscussion, and setAllowCollaboration via a mock HTTP client.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createMemoryForgeSettingsStore, type ForgeCredentialStore } from "../src/git/forge/forgeAuth.js";
import { createForgeService, offeredActions } from "../src/git/forge/forgeService.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

const tempDirs: string[] = [];
after(async () => {
  for (const dir of tempDirs) await rm(dir, { recursive: true, force: true });
});

function memoryCredentials(): ForgeCredentialStore {
  const map = new Map<string, string>();
  return {
    load: async (key) => map.get(key) ?? null,
    save: async (key, value) => {
      map.set(key, value);
    },
    delete: async (key) => {
      map.delete(key);
    },
  };
}

async function createGitLabRepo(remoteUrl = "https://gitlab.example.com/team/sub/app.git"): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-gitlab-ws3c-"));
  tempDirs.push(dir);
  execFileSync("git", ["init", "-q", "-b", "main", dir]);
  execFileSync("git", ["-C", dir, "remote", "add", "origin", remoteUrl]);
  return dir;
}

interface RecordedCall {
  method: string;
  url: string;
  token: string | null;
  body: unknown;
}

function createMockFetch(
  handler: (call: RecordedCall) => { status?: number; json?: unknown; text?: string },
): { fetchImpl: typeof fetch; calls: RecordedCall[] } {
  const calls: RecordedCall[] = [];
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
    const method = (init?.method ?? "GET").toUpperCase();
    const headers = new Headers(init?.headers);
    const rawBody = typeof init?.body === "string" ? init.body : undefined;
    let parsedBody: unknown = undefined;
    if (rawBody) {
      try {
        parsedBody = JSON.parse(rawBody);
      } catch {
        parsedBody = rawBody;
      }
    }
    const call: RecordedCall = {
      method,
      url,
      token: headers.get("PRIVATE-TOKEN"),
      body: parsedBody,
    };
    calls.push(call);
    const out = handler(call);
    const status = out.status ?? 200;
    const bodyText = out.text !== undefined ? out.text : out.json !== undefined ? JSON.stringify(out.json) : "";
    return new Response(bodyText, {
      status,
      headers: { "content-type": "application/json" },
    });
  }) as typeof fetch;
  return { fetchImpl, calls };
}

test("GitLab revertMergeRequest uses POST /merge_requests/:iid/revert when supported", async () => {
  const repo = await createGitLabRepo();
  const { fetchImpl, calls } = createMockFetch((call) => {
    if (call.url.endsWith("/api/v4/user")) return { json: { username: "gina" } };
    if (call.method === "GET" && call.url.endsWith("/merge_requests/14")) {
      return { json: { iid: 14, title: "Add feature", state: "merged", target_branch: "main", merge_commit_sha: "a".repeat(40) } };
    }
    if (call.method === "POST" && call.url.endsWith("/merge_requests/14/revert")) {
      return {
        status: 201,
        json: { iid: 15, web_url: "https://gitlab.example.com/team/sub/app/-/merge_requests/15" },
      };
    }
    return { status: 500, json: { message: `unexpected ${call.method} ${call.url}` } };
  });

  const service = createForgeService({
    gitCommandProvider: createGitCommandProvider(),
    credentialStore: memoryCredentials(),
    settings: createMemoryForgeSettingsStore(),
    fetch: fetchImpl,
    env: () => ({}),
  });
  await service.saveToken({ kind: "gitlab", host: "gitlab.example.com", token: "glpat-secret-token-value-123456" });

  const result = await service.revert({ workspacePath: repo, number: 14, branch: "revert-custom" });
  assert.equal(result.ok, true, result.ok ? "" : result.error.message);
  if (result.ok) {
    assert.equal(result.value.url, "https://gitlab.example.com/team/sub/app/-/merge_requests/15");
    assert.match(result.value.message, /!15/u);
  }
  const postCall = calls.find((entry) => entry.method === "POST" && entry.url.endsWith("/merge_requests/14/revert"));
  assert.ok(postCall);
  assert.equal(postCall.token, "glpat-secret-token-value-123456");
  assert.deepEqual(postCall.body, { branch: "revert-custom" });
});

test("GitLab revertMergeRequest falls back to branch + commit revert + MR on 404 and cleans branch on conflict", async () => {
  const repo = await createGitLabRepo();
  const sha = "12345678" + "b".repeat(32);

  // Success fallback flow
  const okMock = createMockFetch((call) => {
    if (call.url.endsWith("/api/v4/user")) return { json: { username: "gina" } };
    if (call.method === "GET" && call.url.endsWith("/merge_requests/20")) {
      return { json: { iid: 20, title: "Refactor auth", state: "merged", target_branch: "main", merge_commit_sha: sha } };
    }
    if (call.method === "POST" && call.url.endsWith("/merge_requests/20/revert")) {
      return { status: 404, json: { error: "404 Not Found" } };
    }
    if (call.method === "POST" && call.url.endsWith("/repository/branches")) {
      return { status: 201, json: { name: "revert-12345678" } };
    }
    if (call.method === "POST" && call.url.endsWith(`/repository/commits/${sha}/revert`)) {
      return { status: 201, json: { id: "c".repeat(40) } };
    }
    if (call.method === "POST" && call.url.endsWith("/merge_requests")) {
      return { status: 201, json: { iid: 21, web_url: "https://gitlab.example.com/team/sub/app/-/merge_requests/21" } };
    }
    return { status: 500, json: { message: `unexpected ${call.method} ${call.url}` } };
  });

  const serviceOk = createForgeService({
    gitCommandProvider: createGitCommandProvider(),
    credentialStore: memoryCredentials(),
    settings: createMemoryForgeSettingsStore(),
    fetch: okMock.fetchImpl,
    env: () => ({}),
  });
  await serviceOk.saveToken({ kind: "gitlab", host: "gitlab.example.com", token: "glpat-fallback-token-12345678" });
  const reverted = await serviceOk.revert({ workspacePath: repo, number: 20 });
  assert.equal(reverted.ok, true, reverted.ok ? "" : reverted.error.message);
  if (reverted.ok) {
    assert.equal(reverted.value.url, "https://gitlab.example.com/team/sub/app/-/merge_requests/21");
  }
  const createdMrCall = okMock.calls.find((c) => c.method === "POST" && c.url.endsWith("/merge_requests"));
  assert.deepEqual(createdMrCall?.body, {
    source_branch: "revert-12345678",
    target_branch: "main",
    title: 'Revert "Refactor auth"',
    description: "This reverts merge request !20.",
    remove_source_branch: true,
  });

  // Conflict fallback deletes the temporary revert branch and reports the conflict
  const conflictMock = createMockFetch((call) => {
    if (call.url.endsWith("/api/v4/user")) return { json: { username: "gina" } };
    if (call.method === "GET" && call.url.endsWith("/merge_requests/20")) {
      return { json: { iid: 20, title: "Refactor auth", state: "merged", target_branch: "main", squash_commit_sha: sha } };
    }
    if (call.method === "POST" && call.url.endsWith("/merge_requests/20/revert")) {
      return { status: 404, json: { error: "404 Not Found" } };
    }
    if (call.method === "POST" && call.url.endsWith("/repository/branches")) {
      return { status: 201, json: { name: "revert-12345678" } };
    }
    if (call.method === "POST" && call.url.endsWith(`/repository/commits/${sha}/revert`)) {
      return { status: 409, json: { message: "Commit could not be reverted due to conflicts" } };
    }
    if (call.method === "DELETE" && call.url.endsWith("/repository/branches/revert-12345678")) {
      return { status: 204 };
    }
    return { status: 500, json: { message: `unexpected ${call.method} ${call.url}` } };
  });

  const serviceConflict = createForgeService({
    gitCommandProvider: createGitCommandProvider(),
    credentialStore: memoryCredentials(),
    settings: createMemoryForgeSettingsStore(),
    fetch: conflictMock.fetchImpl,
    env: () => ({}),
  });
  await serviceConflict.saveToken({ kind: "gitlab", host: "gitlab.example.com", token: "glpat-conflict-token-12345678" });
  const failed = await serviceConflict.revert({ workspacePath: repo, number: 20 });
  assert.equal(failed.ok, false);
  if (!failed.ok) {
    assert.match(failed.error.message, /conflict/iu);
  }
  assert.ok(
    conflictMock.calls.some((c) => c.method === "DELETE" && c.url.endsWith("/repository/branches/revert-12345678")),
    "temporary revert branch must be cleaned up on conflict",
  );
});

test("GitLab revertMergeRequest refuses unmerged MR before any write", async () => {
  const repo = await createGitLabRepo();
  const { fetchImpl, calls } = createMockFetch((call) => {
    if (call.url.endsWith("/api/v4/user")) return { json: { username: "gina" } };
    if (call.method === "GET" && call.url.endsWith("/merge_requests/9")) {
      return { json: { iid: 9, title: "Open MR", state: "opened", target_branch: "main" } };
    }
    return { status: 500, json: { message: "write should not happen" } };
  });

  const service = createForgeService({
    gitCommandProvider: createGitCommandProvider(),
    credentialStore: memoryCredentials(),
    settings: createMemoryForgeSettingsStore(),
    fetch: fetchImpl,
    env: () => ({}),
  });
  await service.saveToken({ kind: "gitlab", host: "gitlab.example.com", token: "glpat-open-token-1234567890" });

  const refused = await service.revert({ workspacePath: repo, number: 9 });
  assert.equal(refused.ok, false);
  if (!refused.ok) {
    assert.equal(refused.error.code, "invalid");
    assert.match(refused.error.message, /only a merged merge request/iu);
  }
  assert.equal(calls.some((c) => c.method !== "GET"), false, "no write request may fire for an unmerged MR");
});

test("GitLab resolveOverviewDiscussion resolves and reopens discussions and rejects invalid ids", async () => {
  const repo = await createGitLabRepo();
  const { fetchImpl, calls } = createMockFetch((call) => {
    if (call.url.endsWith("/api/v4/user")) return { json: { username: "gina" } };
    if (call.method === "PUT" && call.url.includes("/merge_requests/12/discussions/disc-overview-1")) {
      return { json: { id: "disc-overview-1", notes: [{ resolvable: true, resolved: (call.body as { resolved: boolean }).resolved }] } };
    }
    return { status: 404, json: { message: "Discussion not found" } };
  });

  const service = createForgeService({
    gitCommandProvider: createGitCommandProvider(),
    credentialStore: memoryCredentials(),
    settings: createMemoryForgeSettingsStore(),
    fetch: fetchImpl,
    env: () => ({}),
  });
  await service.saveToken({ kind: "gitlab", host: "gitlab.example.com", token: "glpat-disc-token-1234567890" });

  const resolved = await service.resolveDiscussion({
    workspacePath: repo,
    number: 12,
    discussionId: "disc-overview-1",
    resolved: true,
  });
  assert.equal(resolved.ok, true, resolved.ok ? "" : resolved.error.message);
  const reopened = await service.resolveDiscussion({
    workspacePath: repo,
    number: 12,
    discussionId: "disc-overview-1",
    resolved: false,
  });
  assert.equal(reopened.ok, true, reopened.ok ? "" : reopened.error.message);

  const putCalls = calls.filter((c) => c.method === "PUT");
  assert.equal(putCalls.length, 2);
  assert.deepEqual(putCalls[0]?.body, { resolved: true });
  assert.deepEqual(putCalls[1]?.body, { resolved: false });

  const badId = await service.resolveDiscussion({
    workspacePath: repo,
    number: 12,
    discussionId: "../other",
    resolved: true,
  });
  assert.equal(badId.ok, false);
  if (!badId.ok) assert.equal(badId.error.code, "invalid");
});

test("GitLab setAllowCollaboration toggles allow_collaboration on open MRs and refuses merged MRs", async () => {
  const repo = await createGitLabRepo();
  let mrState = "opened";
  const { fetchImpl, calls } = createMockFetch((call) => {
    if (call.url.endsWith("/api/v4/user")) return { json: { username: "gina" } };
    if (call.method === "GET" && call.url.endsWith("/merge_requests/31")) {
      return {
        json: {
          iid: 31,
          title: "Fork contribution",
          state: mrState,
          web_url: "https://gitlab.example.com/team/sub/app/-/merge_requests/31",
          allow_collaboration: false,
        },
      };
    }
    if (call.method === "PUT" && call.url.endsWith("/merge_requests/31")) {
      return {
        json: {
          iid: 31,
          web_url: "https://gitlab.example.com/team/sub/app/-/merge_requests/31",
          allow_collaboration: (call.body as { allow_collaboration: boolean }).allow_collaboration,
        },
      };
    }
    return { status: 500, json: { message: `unexpected ${call.method} ${call.url}` } };
  });

  const service = createForgeService({
    gitCommandProvider: createGitCommandProvider(),
    credentialStore: memoryCredentials(),
    settings: createMemoryForgeSettingsStore(),
    fetch: fetchImpl,
    env: () => ({}),
  });
  await service.saveToken({ kind: "gitlab", host: "gitlab.example.com", token: "glpat-collab-token-12345678" });

  const enabled = await service.setAllowCollaboration({
    workspacePath: repo,
    number: 31,
    allowCollaboration: true,
  });
  assert.equal(enabled.ok, true, enabled.ok ? "" : enabled.error.message);
  const putCall = calls.find((c) => c.method === "PUT" && c.url.endsWith("/merge_requests/31"));
  assert.deepEqual(putCall?.body, { allow_collaboration: true });

  mrState = "merged";
  const refused = await service.setAllowCollaboration({
    workspacePath: repo,
    number: 31,
    allowCollaboration: false,
  });
  assert.equal(refused.ok, false);
  if (!refused.ok) assert.equal(refused.error.code, "invalid");
});

test("offeredActions restricts revert to merged MRs and allow-collaboration to open MRs", () => {
  const base = {
    kind: "gitlab" as const,
    host: "gitlab.example.com",
    number: 1,
    title: "T",
    body: "",
    draft: false,
    url: "",
    sourceBranch: "feat",
    targetBranch: "main",
    author: "gina",
    reviewers: [],
    mergeable: true,
    headSha: null,
    updatedAt: null,
  };
  const caps = ["read", "edit", "merge", "reopen", "revert", "resolve-discussion", "allow-collaboration"] as const;
  const openActions = offeredActions({ ...base, state: "open" }, [...caps]);
  assert.ok(openActions.includes("allow-collaboration"));
  assert.ok(!openActions.includes("revert"));
  const mergedActions = offeredActions({ ...base, state: "merged" }, [...caps]);
  assert.ok(mergedActions.includes("revert"));
  assert.ok(!mergedActions.includes("allow-collaboration"));
  const closedActions = offeredActions({ ...base, state: "closed" }, [...caps]);
  assert.ok(!closedActions.includes("revert"));
  assert.ok(!closedActions.includes("allow-collaboration"));
});
