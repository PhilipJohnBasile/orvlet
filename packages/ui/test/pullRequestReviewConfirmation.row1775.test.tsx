import "./domGlobals.js";
// Run with: pnpm exec tsx --test packages/ui/test/pullRequestReviewConfirmation.row1775.test.tsx (from packages/ui)
// Ledger row 1775 (specs/github.md, "Submitting a review"; specs/github-review-draft-comments.md): the user chooses
// Comment, Approve or Request changes, sees the decision and body for confirmation, and only then is one review
// posted through the user's own GitHub access.
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { SubmitPullRequestReviewDialog } from "../src/git-action-menu/SubmitPullRequestReviewDialog.js";
import { testDom } from "./domGlobals.js";

const HEAD = "a".repeat(40);
const settle = () => act(async () => new Promise((resolve) => setTimeout(resolve, 10)));

function typeInto(doc: Document, selector: string, value: string) {
  const field = doc.querySelector<HTMLTextAreaElement>(selector);
  assert.ok(field, `expected ${selector}`);
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")?.set;
  setter!.call(field, value);
  field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

async function mountDialog(repository = "confirm", headSha = HEAD) {
  const container = testDom.window.document.getElementById("root")!;
  const posts: Array<{ event: string; body: string; headSha: string; number: number }> = [];
  let open = true;
  const services = {
    gitService: {
      async getPullRequestReviewDiff() {
        return { ok: true as const, value: { headSha, files: [] } };
      },
      async submitPullRequestReview(request: { event: string; body: string; headSha: string; number: number }) {
        posts.push(request);
        return { ok: true as const, value: { id: 1, state: "COMMENTED", url: null } };
      },
    },
  };
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <ServiceProvider services={services as never}>
        <OrvletIntlProvider>
          <SubmitPullRequestReviewDialog open={open} onOpenChange={(next) => void (open = next)} workspacePath="/work/project" pullRequestUrl={`https://github.com/org/${repository}/pull/7`} number={7} headSha={headSha} onSubmitted={() => undefined} />
        </OrvletIntlProvider>
      </ServiceProvider>,
    ),
  );
  await settle();
  const doc = container.ownerDocument;
  const byTestId = (id: string) => doc.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const chooseKind = async (label: string) => {
    const input = [...doc.querySelectorAll<HTMLInputElement>('input[name="git-pr-review-kind"]')].find((candidate) => candidate.closest("label")?.textContent?.startsWith(label));
    assert.ok(input, label);
    await act(async () => input.click());
  };
  return { doc, posts, byTestId, chooseKind, isOpen: () => open, unmount: () => act(async () => root.unmount()) };
}

test("each decision is shown with its body for confirmation and posts one review only after the second press", async () => {
  for (const [label, event, body] of [
    ["Comment", "COMMENT", "Looks mostly fine."],
    ["Approve", "APPROVE", "Ship it."],
    ["Request changes", "REQUEST_CHANGES", "Please add a test."],
  ] as const) {
    const ui = await mountDialog();
    try {
      await ui.chooseKind(label);
      await act(async () => typeInto(ui.doc, "#git-pr-review-body", body));
      await act(async () => ui.byTestId("git-pr-review-continue")!.click());
      await settle();
      assert.deepEqual(ui.posts, [], `${label}: nothing is posted by the first press`);
      assert.match(ui.byTestId("git-pr-review-confirm-decision")?.textContent ?? "", new RegExp(`Decision: ${label}`, "u"));
      assert.equal(ui.byTestId("git-pr-review-confirm-body")?.textContent, body);
      assert.match(ui.byTestId("git-pr-review-confirm")?.textContent ?? "", /one review on commit aaaaaaa/u);
      assert.ok(ui.byTestId("git-pr-review-submit"), "the posting button replaces the review button");
      assert.equal(ui.byTestId("git-pr-review-continue"), null);
      await act(async () => ui.byTestId("git-pr-review-submit")!.click());
      await settle();
      assert.equal(ui.posts.length, 1, `${label}: exactly one review is posted`);
      assert.deepEqual(ui.posts[0], { workspacePath: "/work/project", number: 7, event, body, headSha: HEAD });
      assert.equal(ui.isOpen(), false);
    } finally {
      await ui.unmount();
    }
  }
});

test("Back returns to editing with the choice and text kept, and Cancel posts nothing", async () => {
  const ui = await mountDialog();
  try {
    await ui.chooseKind("Request changes");
    await act(async () => typeInto(ui.doc, "#git-pr-review-body", "Needs work."));
    await act(async () => ui.byTestId("git-pr-review-continue")!.click());
    await act(async () => ui.byTestId("git-pr-review-back")!.click());
    assert.equal(ui.byTestId("git-pr-review-confirm"), null);
    assert.equal((ui.doc.querySelector("#git-pr-review-body") as HTMLTextAreaElement).value, "Needs work.");
    assert.equal(ui.doc.querySelector<HTMLInputElement>('input[name="git-pr-review-kind"]:checked')?.closest("label")?.textContent?.startsWith("Request changes"), true);
    await act(async () => ui.byTestId("git-pr-review-continue")!.click());
    await act(async () => [...ui.doc.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Cancel")!.click());
    assert.deepEqual(ui.posts, []);
    assert.equal(ui.isOpen(), false);
  } finally {
    await ui.unmount();
  }
});

test("an approval without text says there is no comment, and a comment or change request needs text before review", async () => {
  const approve = await mountDialog("empty-approval");
  try {
    await approve.chooseKind("Approve");
    await act(async () => approve.byTestId("git-pr-review-continue")!.click());
    assert.equal(approve.byTestId("git-pr-review-confirm-body")?.textContent, "(no comment)");
    assert.deepEqual(approve.posts, []);
  } finally {
    await approve.unmount();
  }
  for (const label of ["Comment", "Request changes"]) {
    const ui = await mountDialog("empty-required");
    try {
      await ui.chooseKind(label);
      assert.equal((ui.byTestId("git-pr-review-continue") as HTMLButtonElement).disabled, true, `${label} without text cannot proceed`);
      await act(async () => ui.byTestId("git-pr-review-continue")!.click());
      assert.equal(ui.byTestId("git-pr-review-confirm"), null);
    } finally {
      await ui.unmount();
    }
  }
});

test("reopening on a moved head restores the draft and requires explicit reconfirmation", async () => {
  const first = await mountDialog("moved-head");
  await first.chooseKind("Request changes");
  await act(async () => typeInto(first.doc, "#git-pr-review-body", "Review this change"));
  await first.unmount();
  const next = await mountDialog("moved-head", "b".repeat(40));
  try {
    assert.equal(next.doc.querySelector<HTMLTextAreaElement>("#git-pr-review-body")?.value, "Review this change");
    const proceed = next.byTestId("git-pr-review-continue") as HTMLButtonElement;
    assert.ok(proceed.disabled);
    const accept = [...next.doc.querySelectorAll("button")].find(button => button.textContent === "Use draft for bbbbbbb");
    assert.ok(accept);
    await act(async () => accept.click());
    assert.equal(proceed.disabled, false);
    assert.deepEqual(next.posts, []);
  } finally { await next.unmount(); }
});
