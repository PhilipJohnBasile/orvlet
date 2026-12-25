import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SubmitPullRequestReviewDialog } from "../src/git-action-menu/SubmitPullRequestReviewDialog.js";
import { testDom } from "./domGlobals.js";

const HEAD = "a".repeat(40);
const INLINE_BODY = "Please update this renamed call site.";

function input(document: Document, selector: string, value: string) {
  const field = document.querySelector<HTMLTextAreaElement>(selector);
  assert.ok(field, `expected ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")?.set;
  assert.ok(setter);
  setter.call(field, value);
  field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  return field;
}

const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

test("inline comments stay draft-only, are submitted with one review, and survive a failed submit", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const diffRequests: unknown[] = [];
  const submissions: unknown[] = [];
  let allowOpen = true;
  const services = {
    gitService: {
      async getPullRequestReviewDiff(request: unknown) {
        diffRequests.push(request);
        return {
          ok: true as const,
          value: {
            headSha: HEAD,
            files: [{ path: "src/example.ts", status: "modified", patch: "@@ -4 +4 @@\n-old()\n+new()" }],
          },
        };
      },
      async submitPullRequestReview(request: unknown) {
        submissions.push(request);
        return submissions.length === 1
          ? { ok: false as const, error: { code: "network" as const, message: "Could not reach GitHub." } }
          : { ok: true as const, value: { id: 9, state: "COMMENTED", url: null } };
      },
    },
  };
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services as never}>
        <OrvletIntlProvider>
          <SubmitPullRequestReviewDialog
            open={allowOpen}
            onOpenChange={(open) => {
              allowOpen = open;
            }}
            workspacePath="/work/project"
            number={7}
            headSha={HEAD}
            onSubmitted={() => undefined}
          />
        </OrvletIntlProvider>
      </ServiceProvider>,
    ),
  );
  await settle();

  const doc = container.ownerDocument;
  assert.equal(diffRequests.length, 1);
  assert.deepEqual(submissions, [], "opening and loading a diff do not post review data");
  assert.equal(doc.querySelector('[data-testid="git-pr-review-add-line-4-right"]'), null, "collapsed files mount no diff rows");
  await act(async () => doc.querySelector<HTMLElement>("details summary")!.click());
  await settle();
  const addLine = doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-add-line-4-right"]');
  assert.ok(addLine, "the added diff line can take a draft comment");
  await act(async () => addLine.click());
  await act(async () => { input(doc, "#git-pr-inline-comment-draft", INLINE_BODY); });
  await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-stage-comment"]')!.click());
  assert.deepEqual(submissions, [], "staging a line comment remains local to the dialog");
  await act(async () => doc.querySelector<HTMLElement>("details summary")!.click());
  await settle();
  assert.equal(doc.querySelector('[data-testid="git-pr-review-add-line-4-right"]'), null, "closing a disclosure removes its diff rows");
  assert.match(doc.querySelector('[data-testid="git-pr-review-drafts"]')?.textContent ?? "", /src\/example\.ts.*4/u);

  await act(async () => { input(doc, "#git-pr-review-body", "Please review this change."); });
  // Row 1775: the first press only shows the decision and body; nothing is posted until the second.
  await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-continue"]')!.click());
  await settle();
  assert.deepEqual(submissions, [], "confirmation is shown before any post");
  assert.match(doc.querySelector('[data-testid="git-pr-review-confirm-decision"]')?.textContent ?? "", /Comment/u);
  assert.equal(doc.querySelector('[data-testid="git-pr-review-confirm-body"]')?.textContent, "Please review this change.");
  assert.match(doc.querySelector('[data-testid="git-pr-review-confirm-inline"]')?.textContent ?? "", /1 line comment: src\/example\.ts:4/u);
  const submit = () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-submit"]')!;
  await act(async () => submit().click());
  await settle();
  assert.equal(submissions.length, 1);
  assert.deepEqual(submissions[0], {
    workspacePath: "/work/project",
    number: 7,
    event: "COMMENT",
    body: "Please review this change.",
    headSha: HEAD,
    comments: [{ path: "src/example.ts", line: 4, side: "RIGHT", body: INLINE_BODY }],
  });
  assert.match(doc.querySelector('[data-testid="git-pr-review-drafts"]')?.textContent ?? "", /src\/example\.ts.*4/u);
  assert.equal(doc.querySelector('[data-testid="git-pr-review-error"]')?.textContent, "Could not reach GitHub.");

  assert.ok(doc.querySelector('[data-testid="git-pr-review-confirm"]'), "a failed post keeps the confirmation open");
  await act(async () => submit().click());
  await settle();
  assert.equal(submissions.length, 2);
  assert.deepEqual((submissions[1] as { comments: unknown[] }).comments, (submissions[0] as { comments: unknown[] }).comments);
  assert.equal(allowOpen, false, "the dialog closes after the successful single review post");
  await act(async () => root.unmount());
});


test("late replaced-owner diff is ignored and removed drafts never reach submit", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const submissions: Array<{ comments?: unknown[]; workspaceIdentity?: string; headSha?: string }> = [];
  const reads: Array<(value: unknown) => void> = [];
  const services = { gitService: {
    getPullRequestReviewDiff: () => new Promise((resolve) => { reads.push(resolve); }),
    async submitPullRequestReview(request: { comments?: unknown[]; workspaceIdentity?: string; headSha?: string }) {
      submissions.push(request);
      return { ok: true as const, value: { id: 9, state: "COMMENTED", url: null } };
    },
  } };
  const root = createRoot(container);
  const render = async (identity: string, head = HEAD) => act(async () => root.render(
    <ServiceProvider services={services as never}><OrvletIntlProvider>
      <SubmitPullRequestReviewDialog open onOpenChange={() => undefined}
        workspacePath="/same/path" workspaceIdentity={identity} number={7} headSha={head} onSubmitted={() => undefined} />
    </OrvletIntlProvider></ServiceProvider>,
  ));
  await render("owner-A");
  await render("owner-B");
  assert.equal(reads.length, 2);
  const result = (path: string) => ({ ok: true, value: { headSha: HEAD,
    files: [{ path, status: "modified", patch: "@@ -4 +4 @@\n-old()\n+new()" }] } });
  await act(async () => reads[0]!(result("stale.ts")));
  assert.equal(container.ownerDocument.querySelector('[aria-label="Add comment on stale.ts right line 4"]'), null);
  await act(async () => reads[1]!(result("current.ts")));
  await render("owner-B", "b".repeat(40));
  assert.equal(reads.length, 2, "background head refresh does not replace the reviewed diff");
  const doc = container.ownerDocument;
  assert.equal(doc.querySelector('[aria-label="Add comment on current.ts right line 4"]'), null);
  await act(async () => doc.querySelector<HTMLElement>("details summary")!.click());
  await settle();
  await act(async () => doc.querySelector<HTMLButtonElement>('[aria-label="Add comment on current.ts right line 4"]')!.click());
  await act(async () => { input(doc, "#git-pr-inline-comment-draft", INLINE_BODY); });
  await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-stage-comment"]')!.click());
  await act(async () => doc.querySelector<HTMLButtonElement>('[aria-label="Remove comment 1"]')!.click());
  await act(async () => { input(doc, "#git-pr-review-body", "Review without the removed draft."); });
  await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-continue"]')!.click());
  await act(async () => doc.querySelector<HTMLButtonElement>('[data-testid="git-pr-review-submit"]')!.click());
  assert.equal(submissions.length, 1);
  assert.equal(submissions[0]?.workspaceIdentity, "owner-B");
  assert.equal(submissions[0]?.headSha, HEAD);
  assert.equal(submissions[0]?.comments, undefined);
  await act(async () => root.unmount());
});
