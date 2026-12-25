// Rows 3043 and 3045 (specs/github.md): the PR section edits the title and description and requests
// reviewers. Rendered with a fake service: the edit dialog starts from the forge text and saves once;
// the reviewer picker shows who is already requested and sends the picked entries once.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitHubPullRequest } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";

mock.module(new URL("../src/git-action-menu/ReviewVerdictPanel.tsx", import.meta.url), {
  namedExports: { ReviewVerdictPanel: () => null },
});
const { GitPanePullRequest } = await import("../src/GitPanePullRequest.js");

const HEAD = "a".repeat(40);
const repository = { host: "github.com", owner: "octocat", repo: "Hello-World", remoteName: "origin", isEnterprise: false };
const pullRequest: GitHubPullRequest = {
  number: 7, title: "Forge title", state: "open", isDraft: false, url: "https://github.com/octocat/Hello-World/pull/7",
  baseRefName: "main", headRefName: "fix-parser", author: "octocat", reviewDecision: null, mergeable: "MERGEABLE",
  updatedAt: null, headSha: HEAD, body: "Forge description.", reviewRequests: ["hubot", "octocat/reviewers"],
};
const settle = (ms = 10) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function mount() {
  const updates: Array<Record<string, unknown>> = [];
  const requests: Array<Record<string, unknown>> = [];
  let pullRequestReads = 0;
  const services = {
    gitService: {
      getGitHubStatus: async () => ({ ok: true, value: { method: "gh", ghInstalled: true, hasToken: false, repository, branchName: "fix-parser" } }),
      getPullRequest: async () => {
        pullRequestReads += 1;
        return { ok: true, value: pullRequest };
      },
      getPullRequestChecks: async () => ({ ok: true, value: [] }),
      getPullRequestComments: async () => ({ ok: true, value: [] }),
      updatePullRequest: async (params: Record<string, unknown>) => {
        updates.push(params);
        return { ok: true, value: { number: 7, title: params.title, body: params.body } };
      },
      requestPullRequestReviewers: async (params: Record<string, unknown>) => {
        requests.push(params);
        return { ok: true, value: { number: 7, reviewers: params.reviewers } };
      },
    },
  } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services}>
        <OrvletIntlProvider>
          <TabStoreProvider>
            <GitPanePullRequest workspacePath="/projects/hello" />
          </TabStoreProvider>
        </OrvletIntlProvider>
      </ServiceProvider>,
    ),
  );
  for (let i = 0; i < 30 && !container.querySelector('[data-testid="git-pr-details"]'); i++) await settle();
  return { container, root, updates, requests, reads: () => pullRequestReads };
}

function setFieldValue(field: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const prototype = field instanceof testDom.window.HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(prototype, "value")!.set!.call(field, value);
  field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

test("Edit… opens with the forge title and description and saves the edited text once (row 3043)", async () => {
  const { container, root, updates, reads } = await mount();
  try {
    const doc = container.ownerDocument;
    await act(async () => doc.querySelector<HTMLElement>('[data-testid="git-pr-edit"]')!.click());
    await settle();
    const title = doc.querySelector<HTMLInputElement>('[data-testid="git-pr-edit-title"]')!;
    const body = doc.querySelector<HTMLTextAreaElement>('[data-testid="git-pr-edit-body"]')!;
    assert.equal(title.value, "Forge title");
    assert.equal(body.value, "Forge description.");
    const before = reads();
    await act(async () => {
      setFieldValue(title, "Edited title");
      setFieldValue(body, "Edited description.");
    });
    await act(async () => doc.querySelector<HTMLElement>('[data-testid="git-pr-edit-save"]')!.click());
    await settle();
    assert.equal(updates.length, 0, "the first press only opens the confirmation");
    assert.match(doc.querySelector<HTMLElement>('[data-testid="git-pr-edit-head"]')?.textContent ?? "", /Head: .+ @ /u, "the confirmation shows the head");
    assert.match(doc.querySelector<HTMLElement>('[data-testid="git-pr-edit-confirm-title"]')?.textContent ?? "", /Edited title/u);
    await act(async () => doc.querySelector<HTMLElement>('[data-testid="git-pr-edit-save"]')!.click());
    await settle(30);
    assert.deepEqual(updates, [{ workspacePath: "/projects/hello", number: 7, title: "Edited title", body: "Edited description." }]);
    assert.ok(reads() > before, "the section refreshes after the edit");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Request reviewers… shows who is requested and sends the picked entries once (row 3045)", async () => {
  const { container, root, requests } = await mount();
  try {
    const doc = container.ownerDocument;
    await act(async () => doc.querySelector<HTMLElement>('[data-testid="git-pr-request-reviewers"]')!.click());
    await settle();
    const current = doc.querySelector<HTMLElement>('[data-testid="git-pr-reviewers-current"]')!;
    assert.match(current.textContent ?? "", /hubot/u);
    assert.match(current.textContent ?? "", /octocat\/reviewers/u);
    const input = doc.querySelector<HTMLInputElement>('[data-testid="git-pr-reviewers-input"]')!;
    await act(async () => setFieldValue(input, "mona, octocat/qa"));
    await settle();
    const picked = doc.querySelector<HTMLElement>('[data-testid="git-pr-reviewers-picked"]')!;
    assert.match(picked.textContent ?? "", /mona/u);
    assert.match(picked.textContent ?? "", /octocat\/qa/u);
    await act(async () => doc.querySelector<HTMLElement>('[data-testid="git-pr-reviewers-request"]')!.click());
    await settle(30);
    assert.deepEqual(requests, [{ workspacePath: "/projects/hello", number: 7, reviewers: ["mona", "octocat/qa"], author: "octocat" }]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("Request reviewers… refuses the pull request author before sending (row 3045)", async () => {
  const { container, root, requests } = await mount();
  try {
    const doc = container.ownerDocument;
    await act(async () => doc.querySelector<HTMLElement>('[data-testid="git-pr-request-reviewers"]')!.click());
    await settle();
    const input = doc.querySelector<HTMLInputElement>('[data-testid="git-pr-reviewers-input"]')!;
    await act(async () => setFieldValue(input, "Octocat"));
    await settle();
    assert.match(doc.querySelector<HTMLElement>('[data-testid="git-pr-reviewers-dialog"]')!.textContent ?? "", /cannot request a review from the pull request's author/u);
    assert.equal(doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-reviewers-request"]')!.disabled, true);
    assert.equal(requests.length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});
