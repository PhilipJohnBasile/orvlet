import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitLabMergeRequest } from "@orvlet/shared";
import { GitLabMergeRequestBadge } from "../src/gitlab/GitLabMergeRequestBadge.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

const MR: GitLabMergeRequest = {
  iid: 42,
  title: "Fix startup",
  state: "open",
  isDraft: false,
  url: "https://gitlab.example.com/group/project/-/merge_requests/42",
  sourceBranch: "feature/task-42",
  targetBranch: "main",
  author: "alice",
  updatedAt: "2026-09-30T10:00:00Z",
  headSha: "a".repeat(40),
  description: "Safe fixture",
};

function makeServices(read: (request: { workspacePath: string; workspaceIdentity?: string }) => Promise<unknown>) {
  return {
    gitService: { getGitLabMergeRequestForCurrentBranch: read },
  } as unknown as IServiceAccessor;
}

test("task rows check GitLab only after an explicit action and link the result", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const requests: unknown[] = [];
  try {
    const services = makeServices(async (request) => {
      requests.push(request);
      return { ok: true, value: MR };
    });
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <GitLabMergeRequestBadge workspacePath="/local/task-42" workspaceIdentity=" /local/task-42 " compact />
      </ServiceProvider>,
    ));
    assert.equal(requests.length, 0);
    const check = container.querySelector<HTMLButtonElement>('[data-testid="gitlab-mr-check"]')!;
    assert.ok(check);
    await act(async () => check.click());
    assert.equal(requests.length, 1);
    assert.deepEqual(requests[0], { workspacePath: "/local/task-42", workspaceIdentity: "/local/task-42" });
    const link = container.querySelector<HTMLAnchorElement>('[data-testid="gitlab-mr-link"]')!;
    assert.equal(link.href, MR.url);
    assert.match(link.getAttribute("aria-label") ?? "", /merge request !42: open/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("remote task rows do not query local glab", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let calls = 0;
  try {
    const services = makeServices(async () => {
      calls += 1;
      return { ok: true, value: MR };
    });
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <GitLabMergeRequestBadge
          workspacePath="/remote/repo"
          workspaceIdentity="remote:ssh:host:/repo"
          remoteSessionId="session-1"
          compact
        />
      </ServiceProvider>,
    ));
    assert.equal(container.querySelector('[data-testid="gitlab-mr-badge"]'), null);
    assert.equal(calls, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

test("checking from inside a task row does not reach the row's click handler", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let rowClicks = 0;
  try {
    const services = makeServices(async () => ({ ok: false, error: { code: "failed", message: "offline" } }));
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <div onClick={() => { rowClicks += 1; }}>
          <GitLabMergeRequestBadge workspacePath="/local/row-click-check" compact />
        </div>
      </ServiceProvider>,
    ));
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="gitlab-mr-check"]')!.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[data-testid="gitlab-mr-refresh"]')!.click());
    assert.equal(rowClicks, 0);
  } finally {
    await act(async () => root.unmount());
  }
});

// specs/gitlab-merge-requests.md: a row's metadata line stays quiet until the workspace is checked,
// then shows the same result as the hover/focus action that ran the check.
test("a checked-only badge stays empty until another badge of the same workspace checks", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let calls = 0;
  try {
    const services = makeServices(async () => {
      calls += 1;
      return { ok: true, value: MR };
    });
    await act(async () => root.render(
      <ServiceProvider services={services}>
        <div data-row="metadata">
          <GitLabMergeRequestBadge workspacePath="/local/checked-only" compact checkedOnly />
        </div>
        <div data-row="actions">
          <GitLabMergeRequestBadge workspacePath="/local/checked-only" compact />
        </div>
      </ServiceProvider>,
    ));
    const metadata = container.querySelector('[data-row="metadata"]')!;
    assert.equal(metadata.querySelector('[data-testid="gitlab-mr-badge"]'), null, "nothing before a check");
    assert.equal(calls, 0, "rendering never calls glab");
    await act(async () => container.querySelector<HTMLButtonElement>('[data-row="actions"] [data-testid="gitlab-mr-check"]')!.click());
    assert.equal(calls, 1);
    const link = metadata.querySelector<HTMLAnchorElement>('[data-testid="gitlab-mr-link"]');
    assert.ok(link, "the metadata line shows the checked result");
    assert.equal(link!.href, MR.url);
  } finally {
    await act(async () => root.unmount());
  }
});
