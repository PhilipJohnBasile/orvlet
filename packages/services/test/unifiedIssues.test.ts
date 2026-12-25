// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/services/test/unifiedIssues.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { IssueProjectDescriptor } from "@orvlet/shared/unified-issues";
import { createAzureDevOpsIssueDriver } from "../src/issues/drivers/azureDevOpsIssueDriver.js";
import { createDefaultIssueTrackerRegistry } from "../src/issues/drivers/defaultDrivers.js";
import { createForgejoIssueDriver } from "../src/issues/drivers/forgejoIssueDriver.js";
import { createGitHubIssueDriver } from "../src/issues/drivers/githubIssueDriver.js";
import { createGitLabIssueDriver } from "../src/issues/drivers/gitlabIssueDriver.js";
import { createLinearIssueDriver } from "../src/issues/drivers/linearIssueDriver.js";
import { createIssueTrackerRegistry } from "../src/issues/issueTrackerRegistry.js";
import { IssueServiceError, type IssueTrackerDriver } from "../src/issues/issueTrackerTypes.js";
import {
  createFileProjectTrackerBindingsStore,
  createFileThreadIssuesStore,
  createMemoryProjectTrackerBindingsStore,
  createMemoryThreadIssuesStore,
} from "../src/issues/threadIssuesStore.js";
import { createUnifiedIssueService } from "../src/issues/unifiedIssueService.js";
import type { GitCommandProvider } from "../src/git/providers/gitCommandProvider.js";

function makeStubGit(remotesByPath: Record<string, string>): GitCommandProvider {
  return {
    resolveGitBinary: async () => "git",
    run: async (input) => ({
      binaryPath: "git",
      cwd: input.cwd,
      args: input.args,
      stdout: remotesByPath[input.cwd] ?? "",
      stderr: "",
      exitCode: remotesByPath[input.cwd] ? 0 : 1,
      signal: null,
      durationMs: 1,
      timedOut: false,
      outputTruncated: false,
    }),
  };
}

test("multi-tracker registry covers GitHub, GitLab, Forgejo, Gitea, Azure DevOps, and Linear URLs", async () => {
  const registry = createDefaultIssueTrackerRegistry({
    credentials: { load: async () => "lin_api_testkey1234567890" },
  });
  assert.deepEqual([...registry.kinds], ["github", "gitlab", "forgejo", "gitea", "azure-devops", "linear"]);
  assert.equal(registry.standalone.length, 1);
  assert.equal(registry.standalone[0]!.kind, "linear");

  const gh = registry.parseUrl("https://github.com/acme/app/issues/42");
  assert.equal(gh?.driver.kind, "github");
  assert.equal(gh?.link.scope, "acme/app");
  assert.equal(gh?.link.key, "42");

  const gl = registry.parseUrl("https://gitlab.com/org/sub/repo/-/issues/17");
  assert.equal(gl?.driver.kind, "gitlab");
  assert.equal(gl?.link.scope, "org/sub/repo");
  assert.equal(gl?.link.key, "17");

  const fj = registry.parseUrl("https://codeberg.org/team/tool/issues/9");
  assert.equal(fj?.driver.kind, "forgejo");
  assert.equal(fj?.link.scope, "team/tool");
  assert.equal(fj?.link.key, "9");

  const az = registry.parseUrl("https://dev.azure.com/contoso/Core/_workitems/edit/305");
  assert.equal(az?.driver.kind, "azure-devops");
  assert.equal(az?.link.scope, "contoso/Core");
  assert.equal(az?.link.key, "305");

  const lin = registry.parseUrl("https://linear.app/orvlet-hq/issue/ENG-88/fix-sync");
  assert.equal(lin?.driver.kind, "linear");
  assert.equal(lin?.link.scope, "ENG");
  assert.equal(lin?.link.key, "ENG-88");
  assert.equal(lin?.link.workspace, "orvlet-hq");
});

test("fork + upstream resolution lists both scopes, marks upstream read-only, and enforces requireWritable", async () => {
  const writeCalls: string[] = [];
  const ghDriver: IssueTrackerDriver = {
    kind: "github",
    capabilities: { create: true, edit: true, comment: true, labels: true, assignees: true, linkedPullRequests: true, search: true },
    parseIssueUrl: (url) => createGitHubIssueDriver().parseIssueUrl(url),
    async listIssues(input) {
      if (input.scope === "me/orvlet-fork") {
        return {
          items: [
            {
              key: "10",
              displayKey: "#10",
              title: "Fork issue",
              url: "https://github.com/me/orvlet-fork/issues/10",
              state: { category: "open", name: "open" },
              author: { login: "me" },
              assignees: [],
              labels: [],
              createdAt: "2026-11-20T01:00:00Z",
              updatedAt: "2026-11-20T02:00:00Z",
              closedAt: null,
              commentCount: 0,
            },
          ],
          nextCursor: "2",
        };
      }
      if (input.scope === "upstream-org/orvlet") {
        return {
          items: [
            {
              key: "99",
              displayKey: "#99",
              title: "Upstream roadmap",
              url: "https://github.com/upstream-org/orvlet/issues/99",
              state: { category: "open", name: "open" },
              author: { login: "maintainer" },
              assignees: [],
              labels: [{ name: "enhancement" }],
              createdAt: "2026-11-20T01:30:00Z",
              updatedAt: "2026-11-20T03:00:00Z",
              closedAt: null,
              commentCount: 2,
            },
          ],
          nextCursor: null,
        };
      }
      throw new Error(`Unexpected scope ${input.scope}`);
    },
    async getIssue(input) {
      return {
        key: input.key,
        displayKey: `#${input.key}`,
        title: `Issue #${input.key} in ${input.scope}`,
        url: `https://github.com/${input.scope}/issues/${input.key}`,
        state: { category: "open", name: "open" },
        author: { login: "alice" },
        assignees: [],
        labels: [],
        createdAt: "2026-11-20T01:00:00Z",
        updatedAt: "2026-11-20T02:00:00Z",
        closedAt: null,
        commentCount: 0,
        body: "Body text",
        states: [{ category: "open", name: "open" }, { category: "closed", name: "closed" }],
        comments: [],
        commentsCursor: null,
        linkedPullRequests: [],
      };
    },
    async getComments() {
      return { comments: [], nextCursor: null };
    },
    async create(input) {
      writeCalls.push(`create:${input.scope}`);
      return { key: "11", displayKey: "#11", url: `https://github.com/${input.scope}/issues/11` };
    },
    async comment(input) {
      writeCalls.push(`comment:${input.scope}#${input.key}`);
    },
    async setState(input) {
      writeCalls.push(`setState:${input.scope}#${input.key}:${input.state}`);
    },
    async update(input) {
      writeCalls.push(`update:${input.scope}#${input.key}`);
    },
  };

  const git = makeStubGit({
    "/work/orvlet-fork": [
      "remote.origin.url git@github.com:me/orvlet-fork.git",
      "remote.upstream.url https://github.com/upstream-org/orvlet.git",
    ].join("\n"),
  });
  const project: IssueProjectDescriptor = {
    projectId: "/work/orvlet-fork",
    projectTitle: "Orvlet Fork",
    workspacePath: "/work/orvlet-fork",
  };
  const service = createUnifiedIssueService({
    registry: createIssueTrackerRegistry([ghDriver]),
    git,
    bindings: createMemoryProjectTrackerBindingsStore(),
    threadIssues: createMemoryThreadIssuesStore(),
    listProjects: async () => [project],
  });

  // 1. Fork + upstream listing includes BOTH scopes, ordered newest updated first.
  const listed = await service.list({});
  assert.equal(listed.entries.length, 2);
  assert.equal(listed.entries[0]!.scope, "upstream-org/orvlet");
  assert.equal(listed.entries[0]!.writable, false);
  assert.equal(listed.entries[0]!.scopeRole, "upstream");
  assert.equal(listed.entries[1]!.scope, "me/orvlet-fork");
  assert.equal(listed.entries[1]!.writable, true);
  assert.equal(listed.entries[1]!.scopeRole, "fork");
  assert.equal(listed.nextCursors["github.com me/orvlet-fork"], "2");

  // 2. Read-only inspection succeeds for upstream and external repos on the same host.
  const upstreamDetail = await service.detail({
    projectId: project.projectId,
    tracker: "github",
    host: "github.com",
    scope: "upstream-org/orvlet",
    key: "99",
  });
  assert.equal(upstreamDetail.writable, false);

  const externalResolved = await service.resolveUrl("https://github.com/third-party/lib/issues/500");
  assert.equal(externalResolved.writable, false);
  assert.equal(externalResolved.scope, "third-party/lib");
  const externalDetail = await service.detail(externalResolved);
  assert.equal(externalDetail.writable, false);
  assert.equal(externalDetail.scopeRole, "external");

  // 3. Strict requireWritable refuses writes on upstream AND external repos before touching driver.
  for (const readOnlyScope of ["upstream-org/orvlet", "third-party/lib"]) {
    await assert.rejects(
      service.comment({ projectId: project.projectId, tracker: "github", host: "github.com", scope: readOnlyScope, key: "99", body: "Nope" }),
      (err: unknown) => err instanceof IssueServiceError && err.code === "read-only",
    );
    await assert.rejects(
      service.setState({ projectId: project.projectId, tracker: "github", host: "github.com", scope: readOnlyScope, key: "99", state: "closed" }),
      (err: unknown) => err instanceof IssueServiceError && err.code === "read-only",
    );
    await assert.rejects(
      service.create({ projectId: project.projectId, tracker: "github", host: "github.com", scope: readOnlyScope, title: "Nope", body: "" }),
      (err: unknown) => err instanceof IssueServiceError && err.code === "read-only",
    );
    await assert.rejects(
      service.update({ projectId: project.projectId, tracker: "github", host: "github.com", scope: readOnlyScope, key: "99", title: "Nope" }),
      (err: unknown) => err instanceof IssueServiceError && err.code === "read-only",
    );
  }
  assert.deepEqual(writeCalls, []);

  // 4. Writes inside the fork's own writable scope succeed.
  const created = await service.create({
    projectId: project.projectId,
    tracker: "github",
    host: "github.com",
    scope: "me/orvlet-fork",
    title: "Add feature",
    body: "Details",
  });
  assert.equal(created.displayKey, "#11");
  await service.comment({
    projectId: project.projectId,
    tracker: "github",
    host: "github.com",
    scope: "me/orvlet-fork",
    key: "10",
    body: "Looks good",
  });
  await service.setState({
    projectId: project.projectId,
    tracker: "github",
    host: "github.com",
    scope: "me/orvlet-fork",
    key: "10",
    state: "closed",
  });
  assert.deepEqual(writeCalls, [
    "create:me/orvlet-fork",
    "comment:me/orvlet-fork#10",
    "setState:me/orvlet-fork#10:closed",
  ]);
});

test("standalone Linear binding lists alongside GitHub, verifies canonical workspace URL, and refuses unbound teams", async () => {
  const linearFetch: typeof fetch = async (_url, init) => {
    const body = JSON.parse(String(init?.body ?? "{}")) as { operationName: string; variables: Record<string, unknown> };
    if (body.operationName === "ListLinearIssues") {
      return new Response(
        JSON.stringify({
          data: {
            issues: {
              nodes: [
                {
                  id: "lin-1",
                  identifier: "ENG-42",
                  title: "Ship unified issues",
                  url: "https://linear.app/my-org/issue/ENG-42/ship-unified-issues",
                  createdAt: "2026-11-20T05:00:00Z",
                  updatedAt: "2026-11-20T06:00:00Z",
                  state: { id: "st-1", name: "In Progress", type: "started" },
                  creator: { id: "u1", displayName: "dev", name: "Dev" },
                  assignee: null,
                  labels: { nodes: [{ name: "wave-1b", color: "#5e6ad2" }] },
                },
              ],
              pageInfo: { hasNextPage: false, endCursor: null },
            },
          },
        }),
        { status: 200 },
      );
    }
    if (body.operationName === "GetLinearIssue") {
      const id = String(body.variables.id);
      return new Response(
        JSON.stringify({
          data: {
            issue: {
              id: "lin-1",
              identifier: id,
              title: "Ship unified issues",
              description: "Implement WS-1B",
              url: `https://linear.app/my-org/issue/${id}/ship-unified-issues`,
              createdAt: "2026-11-20T05:00:00Z",
              updatedAt: "2026-11-20T06:00:00Z",
              state: { id: "st-1", name: "In Progress", type: "started" },
              team: {
                id: "team-eng",
                key: id.split("-")[0],
                states: {
                  nodes: [
                    { id: "st-1", name: "In Progress", type: "started", position: 1 },
                    { id: "st-2", name: "Done", type: "completed", position: 2 },
                  ],
                },
              },
              creator: { id: "u1", displayName: "dev", name: "Dev" },
              assignee: null,
              labels: { nodes: [] },
              comments: { nodes: [], pageInfo: { hasNextPage: false, endCursor: null } },
              attachments: {
                nodes: [
                  {
                    url: "https://github.com/acme/orvlet/pull/77",
                    title: "feat: issues hub",
                    metadata: { status: "open" },
                  },
                ],
              },
            },
          },
        }),
        { status: 200 },
      );
    }
    return new Response(JSON.stringify({ data: {} }), { status: 200 });
  };

  const linearDriver = createLinearIssueDriver({
    credentials: { load: async () => "lin_api_testkey1234567890" },
    fetch: linearFetch,
  });
  const ghDriver = createGitHubIssueDriver({
    run: async () => ({
      stdout: JSON.stringify([
        { number: 5, title: "GitHub bug", state: "open", updated_at: "2026-11-20T04:00:00Z", created_at: "2026-11-20T04:00:00Z" },
      ]),
      stderr: "",
      exitCode: 0,
      notFound: false,
      timedOut: false,
    }),
  });

  const bindings = createMemoryProjectTrackerBindingsStore();
  const project: IssueProjectDescriptor = {
    projectId: "/work/orvlet",
    projectTitle: "Orvlet",
    workspacePath: "/work/orvlet",
    remotes: [{ name: "origin", url: "https://github.com/acme/orvlet.git" }],
  };
  await bindings.set(project.projectId, { tracker: "linear", scope: "ENG" });

  const service = createUnifiedIssueService({
    registry: createIssueTrackerRegistry([ghDriver, linearDriver]),
    bindings,
    threadIssues: createMemoryThreadIssuesStore(),
    listProjects: async () => [project],
  });

  // Standalone Linear leads projectScope and lists beside GitHub.
  const primaryScope = await service.projectScope(project.projectId);
  assert.equal(primaryScope.tracker, "linear");
  assert.equal(primaryScope.scope, "ENG");

  const listed = await service.list({});
  assert.deepEqual(
    listed.entries.map((entry) => `${entry.tracker}:${entry.displayKey}`),
    ["linear:ENG-42", "github:#5"],
  );

  // Matching workspace URL resolves and attaches linked PRs from Linear attachments.
  const resolved = await service.resolveUrl("https://linear.app/my-org/issue/ENG-42/ship-unified-issues");
  assert.equal(resolved.writable, true);
  assert.equal(resolved.issue?.linkedPullRequests.length, 1);
  assert.equal(resolved.issue?.linkedPullRequests[0]!.number, 77);

  // Different workspace URL is rejected to prevent cross-workspace team-key collisions.
  await assert.rejects(
    service.resolveUrl("https://linear.app/other-org/issue/ENG-42/wrong"),
    (err: unknown) => err instanceof IssueServiceError && err.code === "not-found",
  );

  // Another team on the same Linear workspace is readable, not writable.
  const otherTeam = await service.resolveUrl("https://linear.app/my-org/issue/OPS-7/other-team");
  assert.equal(otherTeam.writable, false);
  await assert.rejects(
    service.comment({ ...otherTeam, body: "Should refuse" }),
    (err: unknown) => err instanceof IssueServiceError && err.code === "read-only",
  );
});

test("GitLab, Forgejo, and Azure DevOps drivers parse responses and map issue lifecycles", async () => {
  const gitlab = createGitLabIssueDriver({
    run: async (_cmd, args) => {
      if (args.at(-1)?.includes("/notes")) {
        return { stdout: JSON.stringify([{ id: 1, body: "Note text", author: { username: "dev" }, created_at: "2026-11-20T01:00:00Z" }]), stderr: "", exitCode: 0, notFound: false, timedOut: false };
      }
      if (args.at(-1)?.includes("/related_merge_requests")) {
        return { stdout: JSON.stringify([{ iid: 8, title: "Fix subgroup bug", state: "opened", web_url: "https://gitlab.example/g/sub/p/-/merge_requests/8" }]), stderr: "", exitCode: 0, notFound: false, timedOut: false };
      }
      return {
        stdout: JSON.stringify({ iid: 12, title: "Subgroup issue", description: "Details", state: "opened", updated_at: "2026-11-20T01:00:00Z" }),
        stderr: "",
        exitCode: 0,
        notFound: false,
        timedOut: false,
      };
    },
  });
  const glDetail = await gitlab.getIssue({ cwd: "/repo", host: "gitlab.example", scope: "g/sub/p", key: "12" });
  assert.equal(glDetail.displayKey, "#12");
  assert.equal(glDetail.comments.length, 1);
  assert.equal(glDetail.linkedPullRequests.length, 1);

  const forgejo = createForgejoIssueDriver("forgejo", {
    auth: {
      command: (n) => n,
      cliEnv: () => ({}),
      resolve: async () => ({
        status: { kind: "forgejo", host: "code.example", method: "saved-token", account: "dev", enabled: true, allowEnvToken: false, cliInstalled: false, cliAccounts: [] },
        token: "tok_test",
        email: null,
        cli: null,
      }),
    },
    fetch: async () =>
      new Response(
        JSON.stringify([
          { number: 3, title: "Forgejo issue", state: "open", updated_at: "2026-11-20T01:00:00Z" },
          { number: 4, title: "Forgejo PR", state: "open", pull_request: {}, updated_at: "2026-11-20T02:00:00Z" },
        ]),
        { status: 200 },
      ),
  });
  const fjPage = await forgejo.listIssues({ cwd: "/repo", host: "code.example", scope: "team/app", state: "open", limit: 50, sort: "updated" });
  assert.deepEqual(fjPage.items.map((item) => item.key), ["3"]);

  const azure = createAzureDevOpsIssueDriver({
    run: async () => ({
      stdout: JSON.stringify([
        {
          id: 501,
          fields: {
            "System.Title": "Azure work item",
            "System.State": "Active",
            "System.Tags": "backend; priority",
            "System.ChangedDate": "2026-11-20T03:00:00Z",
          },
        },
      ]),
      stderr: "",
      exitCode: 0,
      notFound: false,
      timedOut: false,
    }),
  });
  const azPage = await azure.listIssues({ cwd: "/repo", host: "dev.azure.com", scope: "contoso/Core", state: "open", limit: 50, sort: "updated" });
  assert.equal(azPage.items[0]!.displayKey, "#501");
  assert.deepEqual(azPage.items[0]!.labels.map((l) => l.name), ["backend", "priority"]);
});

test("bidirectional file-backed thread↔issue store persists forward & reverse links with workspace-identity isolation", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-thread-issues-"));
  try {
    const store = createFileThreadIssuesStore({ dataRoot: () => dir });
    const bindingsStore = createFileProjectTrackerBindingsStore({ dataRoot: () => dir });
    await bindingsStore.set("ssh:host-a:/same/path", { tracker: "linear", scope: "eng" });
    const savedBinding = await bindingsStore.get("ssh:host-a:/same/path");
    assert.equal(savedBinding?.scope, "ENG");

    const baseIssue = {
      tracker: "github" as const,
      host: "github.com",
      scope: "acme/app",
      key: "42",
      url: "https://github.com/acme/app/issues/42",
      displayKey: "#42",
      title: "Fix race",
      source: "agent" as const,
      linkedAt: 1000,
    };

    // Two distinct workspaces with identical filesystem paths but different remote identities never collide.
    const first = await store.link({
      ...baseIssue,
      projectId: "ssh:host-a:/same/path",
      workspacePath: "/same/path",
      workspaceIdentity: "ssh:host-a:/same/path",
      taskId: "task-1",
      taskTitle: "Host A fix",
    });
    assert.equal(first.alreadyLinked, false);

    // Idempotent duplicate link.
    const dup = await store.link({
      ...baseIssue,
      projectId: "ssh:host-a:/same/path",
      workspacePath: "/same/path",
      workspaceIdentity: "ssh:host-a:/same/path",
      taskId: "task-1",
      taskTitle: "Host A fix",
    });
    assert.equal(dup.alreadyLinked, true);

    const second = await store.link({
      ...baseIssue,
      projectId: "ssh:host-b:/same/path",
      workspacePath: "/same/path",
      workspaceIdentity: "ssh:host-b:/same/path",
      taskId: "task-1",
      taskTitle: "Host B fix",
      linkedAt: 2000,
    });
    assert.equal(second.alreadyLinked, false);

    // Forward lookups stay partitioned by workspaceIdentity.
    const hostALinks = await store.listTaskIssues({
      workspacePath: "/same/path",
      workspaceIdentity: "ssh:host-a:/same/path",
      taskId: "task-1",
    });
    assert.equal(hostALinks.length, 1);
    assert.equal(hostALinks[0]!.taskTitle, "Host A fix");

    const hostBLinks = await store.listTaskIssues({
      workspacePath: "/same/path",
      workspaceIdentity: "ssh:host-b:/same/path",
      taskId: "task-1",
    });
    assert.equal(hostBLinks.length, 1);
    assert.equal(hostBLinks[0]!.taskTitle, "Host B fix");

    // Reverse lookup lists BOTH linked threads for issue #42 across workspaces.
    const threads = await store.listIssueThreads({
      tracker: "github",
      host: "github.com",
      scope: "ACME/APP",
      key: "42",
    });
    assert.equal(threads.length, 2);
    assert.deepEqual(
      threads.map((t) => t.workspaceIdentity),
      ["ssh:host-b:/same/path", "ssh:host-a:/same/path"],
    );

    // Unlink removes only Host A's thread from both forward and reverse indexes.
    const unlinked = await store.unlink({
      workspacePath: "/same/path",
      workspaceIdentity: "ssh:host-a:/same/path",
      taskId: "task-1",
      key: { tracker: "github", host: "github.com", scope: "acme/app", key: "42" },
    });
    assert.equal(unlinked.wasLinked, true);

    const unlinkedAgain = await store.unlink({
      workspacePath: "/same/path",
      workspaceIdentity: "ssh:host-a:/same/path",
      taskId: "task-1",
      key: { tracker: "github", host: "github.com", scope: "acme/app", key: "42" },
    });
    assert.equal(unlinkedAgain.wasLinked, false);

    assert.equal(
      (await store.listTaskIssues({ workspacePath: "/same/path", workspaceIdentity: "ssh:host-a:/same/path", taskId: "task-1" })).length,
      0,
    );
    const remainingThreads = await store.listIssueThreads({
      tracker: "github",
      host: "github.com",
      scope: "acme/app",
      key: "42",
    });
    assert.equal(remainingThreads.length, 1);
    assert.equal(remainingThreads[0]!.workspaceIdentity, "ssh:host-b:/same/path");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
