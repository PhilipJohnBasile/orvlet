// Row 2410 (specs/github.md, "Submitting a review"): after the user's review is submitted from the pull
// request section, the section's review comments refresh at once, without a manual reload; the comments
// are read again exactly once for that submission, and a failed submission refreshes nothing.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitHubPullRequest, GitHubReviewComment } from "@orvlet/shared";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";

// The verdict panel opens a task connection of its own; it is not what this row is about.
mock.module(new URL("../src/git-action-menu/ReviewVerdictPanel.tsx", import.meta.url), {
  namedExports: { ReviewVerdictPanel: () => null },
});
const { GitPanePullRequest } = await import("../src/GitPanePullRequest.js");

const HEAD = "a".repeat(40);
const repository = { host: "github.com", owner: "octocat", repo: "Hello-World", remoteName: "origin", isEnterprise: false };
const pullRequest: GitHubPullRequest = {
  number: 7, title: "Parser fix", state: "open", isDraft: false, url: "https://github.com/octocat/Hello-World/pull/7",
  baseRefName: "main", headRefName: "fix-parser", author: "octocat", reviewDecision: null, mergeable: "MERGEABLE", updatedAt: null, headSha: HEAD,
};
const posted: GitHubReviewComment = { id: 501, author: "orvlet-review", path: "src/parser.ts", line: 12, body: "Handle the empty input case.", createdAt: null } as never;
const settle = (ms = 10) => act(async () => new Promise((resolve) => setTimeout(resolve, ms)));

async function mount(submitOk: boolean) {
  let submitted = false;
  let commentReads = 0;
  const services = {
    gitService: {
      getGitHubStatus: async () => ({ ok: true, value: { method: "gh", ghInstalled: true, hasToken: false, repository, branchName: "fix-parser" } }),
      getPullRequest: async () => ({ ok: true, value: pullRequest }),
      getPullRequestChecks: async () => ({ ok: true, value: [] }),
      getPullRequestComments: async () => {
        commentReads += 1;
        return { ok: true, value: submitted ? [posted] : [] };
      },
      getPullRequestReviewDiff: async () => ({ ok: true, value: { headSha: HEAD, files: [] } }),
      submitPullRequestReview: async () => {
        if (!submitOk) return { ok: false, error: { message: "GitHub refused the review." } };
        submitted = true;
        return { ok: true, value: { id: 1, state: "COMMENTED", url: null } };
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
  return { container, root, reads: () => commentReads };
}

async function submitComment(container: HTMLElement) {
  const doc = container.ownerDocument;
  const byTestId = (id: string) => doc.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  await act(async () => byTestId("git-pr-review")!.click());
  await settle();
  const kind = [...doc.querySelectorAll<HTMLInputElement>('input[name="git-pr-review-kind"]')].find((input) => input.closest("label")?.textContent?.startsWith("Comment"))!;
  await act(async () => kind.click());
  const field = doc.querySelector<HTMLTextAreaElement>("#git-pr-review-body")!;
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!;
  await act(async () => {
    setter.call(field, "Handle the empty input case.");
    field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  await act(async () => byTestId("git-pr-review-continue")!.click());
  await settle();
  await act(async () => byTestId("git-pr-review-submit")!.click());
  await settle(30);
}

test("a submitted review's comments appear in the section without a manual reload", async () => {
  const { container, root, reads } = await mount(true);
  try {
    assert.match(container.textContent ?? "", /No review comments\./u);
    const before = reads();
    await submitComment(container);
    assert.equal(reads(), before + 1, "the comments are read again once after the submission");
    assert.match(container.textContent ?? "", /1 review comment/u);
    assert.match(container.textContent ?? "", /Handle the empty input case\./u);
    assert.match(container.textContent ?? "", /orvlet-review/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("a refused review refreshes nothing and keeps the section as it was", async () => {
  const { container, root, reads } = await mount(false);
  try {
    const before = reads();
    await submitComment(container);
    assert.equal(reads(), before, "no refresh after a failed submission");
    assert.match(container.textContent ?? "", /No review comments\./u);
    const alert = container.ownerDocument.querySelector<HTMLElement>('[data-testid="git-pr-review-error"]');
    assert.equal(alert?.textContent, "GitHub refused the review.", "the refusal is shown in the dialog");
  } finally {
    await act(async () => root.unmount());
  }
});
