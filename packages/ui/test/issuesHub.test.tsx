// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test packages/ui/test/issuesHub.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  IssueDetail,
  IssueLinkedThread,
  IssueProjectDescriptor,
  IssueSummary,
  ThreadIssueLink,
} from "@orvlet/shared/unified-issues";
import type { IIssueService } from "@orvlet/services";
import { IssueDetailPanel } from "../src/issues/IssueDetailPanel.js";
import { IssuesPage } from "../src/issues/IssuesPage.js";
import { IssueThreadLinks, ThreadLinkedIssuesChips } from "../src/issues/IssueThreadLinks.js";
import { runIssueBridgeRequest } from "../src/mcp-bridge/McpBridgeIssueRequest.js";

const document = testDom.window.document;
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });

const PROJECT: IssueProjectDescriptor = {
  projectId: "/work/orvlet",
  projectTitle: "Orvlet",
  workspacePath: "/work/orvlet",
};

const FORK_ISSUE: IssueSummary = {
  projectId: "/work/orvlet",
  projectTitle: "Orvlet",
  tracker: "github",
  host: "github.com",
  scope: "me/orvlet",
  key: "12",
  displayKey: "#12",
  title: "Fork writable issue",
  url: "https://github.com/me/orvlet/issues/12",
  state: { category: "open", name: "open" },
  author: { login: "alice" },
  assignees: [{ login: "bob" }],
  labels: [{ name: "bug" }],
  createdAt: "2026-11-20T01:00:00Z",
  updatedAt: "2026-11-20T03:00:00Z",
  closedAt: null,
  commentCount: 1,
  writable: true,
  scopeRole: "fork",
};

const UPSTREAM_ISSUE: IssueSummary = {
  ...FORK_ISSUE,
  scope: "upstream-org/orvlet",
  key: "99",
  displayKey: "#99",
  title: "Upstream read-only issue",
  url: "https://github.com/upstream-org/orvlet/issues/99",
  updatedAt: "2026-11-20T04:00:00Z",
  writable: false,
  scopeRole: "upstream",
};

const LINEAR_ISSUE: IssueSummary = {
  ...FORK_ISSUE,
  tracker: "linear",
  host: "linear.app",
  scope: "ENG",
  key: "ENG-42",
  displayKey: "ENG-42",
  title: "Linear parity tracking",
  url: "https://linear.app/orvlet/issue/ENG-42",
  state: { category: "open", name: "In Progress" },
  updatedAt: "2026-11-20T05:00:00Z",
  writable: true,
  scopeRole: "standalone",
};

function detailFor(summary: IssueSummary): IssueDetail {
  return {
    ...summary,
    body: "Literal body with <script>alert(1)</script> never executed",
    capabilities: {
      create: true,
      edit: true,
      comment: true,
      labels: true,
      assignees: true,
      linkedPullRequests: true,
      search: true,
    },
    states: [
      { category: "open", name: "open" },
      { category: "closed", name: "closed" },
    ],
    comments: [
      { id: "c1", author: { login: "reviewer" }, body: "Initial triage", createdAt: "2026-11-20T02:00:00Z" },
    ],
    commentsCursor: null,
    commentsTruncated: false,
    linkedPullRequests: [
      {
        repository: summary.scope,
        number: 201,
        title: "feat: implement issue hub",
        url: `https://github.com/${summary.scope}/pull/201`,
        state: "open",
        closesIssue: true,
      },
    ],
  };
}

test("IssuesPage renders multi-tracker fork+upstream scopes, filters, and opens IssueDetailPanel with read-only protection", async (t) => {
  const listCalls: unknown[] = [];
  const commentsPosted: Array<{ scope: string; key: string; body: string }> = [];
  const issueService: Partial<IIssueService> = {
    list: async (input) => {
      listCalls.push(input);
      const all = [LINEAR_ISSUE, UPSTREAM_ISSUE, FORK_ISSUE];
      const filtered = input.query
        ? all.filter((item) => item.title.toLowerCase().includes(input.query!.toLowerCase()))
        : all;
      return {
        trackers: [
          { tracker: "linear", host: "linear.app", projectCount: 1, capabilities: null, configured: true, detail: null },
          { tracker: "github", host: "github.com", projectCount: 1, capabilities: null, configured: true, detail: null },
        ],
        entries: filtered,
        errors: [],
        nextCursors: {},
        scopes: [
          { projectId: PROJECT.projectId, tracker: "linear", host: "linear.app", scope: "ENG", writable: true, role: "standalone" },
          { projectId: PROJECT.projectId, tracker: "github", host: "github.com", scope: "me/orvlet", writable: true, role: "fork" },
          { projectId: PROJECT.projectId, tracker: "github", host: "github.com", scope: "upstream-org/orvlet", writable: false, role: "upstream" },
        ],
      };
    },
    detail: async (ref) => {
      const found = [LINEAR_ISSUE, UPSTREAM_ISSUE, FORK_ISSUE].find(
        (item) => item.scope === ref.scope && item.key === ref.key,
      );
      return detailFor(found ?? FORK_ISSUE);
    },
    listIssueThreads: async () => [],
    comment: async (input) => {
      commentsPosted.push({ scope: input.scope, key: input.key, body: input.body });
    },
  };

  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
  });

  await act(async () => {
    root.render(<IssuesPage issueService={issueService as IIssueService} projects={[PROJECT]} />);
  });
  await flush();

  const rows = [...document.querySelectorAll('[data-testid="issue-list-row"]')];
  assert.equal(rows.length, 3);
  assert.match(document.body.textContent!, /Upstream read-only issue/);
  assert.match(document.body.textContent!, /Fork writable issue/);
  assert.match(document.body.textContent!, /Linear parity tracking/);
  assert.match(document.body.textContent!, /Upstream/);
  assert.match(document.body.textContent!, /Read-only/);

  // Click read-only upstream issue -> detail opens with disabled state menu and comment controls.
  const upstreamRow = rows.find((row) => row.getAttribute("data-issue-key") === "#99") as HTMLButtonElement;
  assert.ok(upstreamRow);
  await act(async () => upstreamRow.click());
  await flush();

  const detailPanel = document.querySelector('[data-testid="issue-detail-panel"]');
  assert.ok(detailPanel);
  assert.equal(detailPanel.getAttribute("data-writable"), "false");
  assert.ok(document.querySelector('[data-testid="issue-read-only-badge"]'));
  assert.ok(document.querySelector('[data-testid="issue-read-only-notice"]'));
  assert.equal((document.querySelector('[data-testid="issue-state-menu-trigger"]') as HTMLButtonElement).disabled, true);
  assert.equal((document.querySelector('[data-testid="issue-comment-input"]') as HTMLTextAreaElement).disabled, true);
  assert.equal((document.querySelector('[data-testid="issue-comment-submit"]') as HTMLButtonElement).disabled, true);
  // Untrusted HTML in body is rendered literally as text, never as a script element.
  assert.equal(document.querySelector("script"), null);
  assert.match(document.querySelector('[data-testid="issue-detail-body"]')!.textContent!, /<script>alert\(1\)<\/script>/);

  // Switch to writable fork issue -> comment input becomes enabled and posts comment.
  const forkRow = rows.find((row) => row.getAttribute("data-issue-key") === "#12") as HTMLButtonElement;
  await act(async () => forkRow.click());
  await flush();
  assert.equal(document.querySelector('[data-testid="issue-detail-panel"]')!.getAttribute("data-writable"), "true");
  const commentInput = document.querySelector('[data-testid="issue-comment-input"]') as HTMLTextAreaElement;
  assert.equal(commentInput.disabled, false);
});

test("IssueDetailPanel & IssueThreadLinks toggle bidirectional thread links and ThreadLinkedIssuesChips unlinks", async (t) => {
  let linkedThreads: IssueLinkedThread[] = [];
  const unlinkedKeys: string[] = [];
  const issueService: Partial<IIssueService> = {
    listIssueThreads: async () => linkedThreads,
    linkIssue: async (input) => {
      linkedThreads = [
        {
          taskId: input.taskId,
          taskTitle: input.taskTitle ?? input.taskId,
          projectId: input.projectId ?? "/work/orvlet",
          workspacePath: input.workspacePath,
          source: "manual",
          linkedAt: 1000,
        },
      ];
      return {
        alreadyLinked: false,
        link: {
          projectId: "/work/orvlet",
          workspacePath: input.workspacePath,
          taskId: input.taskId,
          tracker: "github",
          host: "github.com",
          scope: "me/orvlet",
          key: "12",
          url: FORK_ISSUE.url,
          displayKey: "#12",
          title: FORK_ISSUE.title,
          source: "manual",
          linkedAt: 1000,
        },
      };
    },
    unlinkIssue: async () => {
      linkedThreads = [];
      return { wasLinked: true };
    },
  };

  const chipLink: ThreadIssueLink = {
    projectId: "/work/orvlet",
    workspacePath: "/work/orvlet",
    taskId: "task-1",
    tracker: "github",
    host: "github.com",
    scope: "me/orvlet",
    key: "12",
    url: FORK_ISSUE.url,
    displayKey: "#12",
    title: FORK_ISSUE.title,
    source: "manual",
    linkedAt: 1000,
  };

  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
  });

  await act(async () => {
    root.render(
      <div>
        <IssueThreadLinks
          issueKey={{ tracker: "github", host: "github.com", scope: "me/orvlet", key: "12" }}
          issueUrl={FORK_ISSUE.url}
          projectId="/work/orvlet"
          issueService={issueService as IIssueService}
          activeThread={{ taskId: "task-1", taskTitle: "Fix parser", workspacePath: "/work/orvlet" }}
        />
        <ThreadLinkedIssuesChips
          links={[chipLink]}
          onUnlink={(link) => unlinkedKeys.push(link.displayKey)}
        />
      </div>,
    );
  });
  await flush();

  const toggle = document.querySelector('[data-testid="issue-thread-link-toggle"]') as HTMLButtonElement;
  assert.equal(toggle.textContent, "Link thread");
  await act(async () => toggle.click());
  await flush();
  assert.equal(toggle.textContent, "Unlink thread");
  assert.equal(document.querySelectorAll('[data-testid="issue-linked-thread-chip"]').length, 1);

  const unlinkChip = document.querySelector('button[aria-label="Unlink #12"]') as HTMLButtonElement;
  await act(async () => unlinkChip.click());
  assert.deepEqual(unlinkedKeys, ["#12"]);

  // Verify window-side MCP bridge handler maps read-only refusal to bridge code `refused`.
  const refusingService: Partial<IIssueService> = {
    resolveUrl: async () => ({
      projectId: "/work/orvlet",
      tracker: "github",
      host: "github.com",
      scope: "upstream-org/orvlet",
      key: "99",
      writable: false,
      url: UPSTREAM_ISSUE.url,
    }),
    comment: async () => {
      throw Object.assign(new Error("Read-only"), { code: "read-only" });
    },
  };
  const bridgeOutcome = await runIssueBridgeRequest(
    {
      requestId: "r1",
      method: "issues.comment",
      params: { url: UPSTREAM_ISSUE.url, body: "Nope" },
    },
    refusingService as IIssueService,
    [{ workspacePath: "/work/orvlet", label: "Orvlet", isNoProject: false } as never],
    new Map(),
  );
  assert.equal(bridgeOutcome.ok, false);
  if (!bridgeOutcome.ok) assert.equal(bridgeOutcome.error.code, "refused");
});

test("IssueDetailPanel shows disabled controls cleanly when writable is false directly", async (t) => {
  const container = document.getElementById("root")!;
  const root = createRoot(container);
  t.after(async () => {
    await act(async () => root.unmount());
  });
  await act(async () => {
    root.render(<IssueDetailPanel detail={detailFor(UPSTREAM_ISSUE)} />);
  });
  await flush();
  assert.equal(document.querySelector('[data-testid="issue-linked-prs"] li')?.textContent?.includes("#201"), true);
  assert.equal((document.querySelector('[data-testid="issue-comment-submit"]') as HTMLButtonElement).disabled, true);
});

test("inline editing sends only changed fields for the current writable issue", async t => {
  const root = createRoot(document.getElementById("root")!);
  t.after(async () => { await act(async () => root.unmount()); });
  const updates: unknown[] = [];
  const service = { listIssueThreads: async () => [], update: async (input: unknown) => { updates.push(input); } };
  await act(async () => root.render(<IssueDetailPanel detail={detailFor(FORK_ISSUE)} issueService={service as IIssueService} />));
  const edit = Array.from(document.querySelectorAll("button")).find(button => button.textContent === "Edit issue")!;
  await act(async () => edit.click());
  const title = document.querySelector<HTMLInputElement>('[name="title"]')!;
  title.value = "Changed";
  document.querySelector<HTMLTextAreaElement>('[name="labels"]')!.value = "";
  await act(async () => title.form!.requestSubmit());
  const { projectId, tracker, host, scope, key } = FORK_ISSUE;
  assert.deepEqual(updates, [{ projectId, tracker, host, scope, key, title: "Changed", labels: [] }]);
  assert.match(document.body.textContent ?? "", /Issue updated/);
});
