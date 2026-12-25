// Production mounted fields and service doubles only; no Electron, model, CLI or account.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { ForgeReferenceRequest, ForgeRepositoryInfo } from "@orvlet/shared";
import { ForgePullRequestPanel } from "../src/ForgePullRequestPanel.js";
import { EditPullRequestDialog } from "../src/git-action-menu/PullRequestEditDialogs.js";
import { SubmitPullRequestReviewDialog } from "../src/git-action-menu/SubmitPullRequestReviewDialog.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

const info: ForgeRepositoryInfo = { kind: "gitlab", host: "gitlab.test", path: "o/r", capabilities: ["read", "create"], status: null };
const pr = { kind: "gitlab", host: "gitlab.test", number: 5, title: "Title", body: "Body", state: "open", draft: false,
  url: "https://gitlab.test/o/r/-/merge_requests/5", sourceBranch: "feature", targetBranch: "main", author: "ada", reviewers: [], mergeable: true, headSha: "a".repeat(40), updatedAt: null };
const doc = testDom.window.document;
const tick = (ms = 0) => act(async () => { await new Promise((resolve) => setTimeout(resolve, ms)); });
function key(node: HTMLElement, key: string, extra = {}) {
  const event = new testDom.window.KeyboardEvent("keydown", { key, bubbles: true, cancelable: true, ...extra });
  node.dispatchEvent(event); return event;
}
async function type(node: HTMLTextAreaElement, value: string, start = value.length, end = start) {
  await act(async () => {
    node.focus();
    Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(node, value);
    node.setSelectionRange(start, end);
    node.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

async function fixture() {
  const container = doc.getElementById("root")!;
  const root = createRoot(container);
  const requests: ForgeReferenceRequest[] = [];
  const posts: unknown[] = [];
  let search: (request: ForgeReferenceRequest) => Promise<unknown> = async (request) => ({ ok: true, value: [
    { token: `${request.sigil}${request.sigil === "@" ? "ada" : "125"}`, label: "First result" },
    { token: `${request.sigil}${request.sigil === "@" ? "adam" : "126"}`, label: "Second result" },
  ] });
  const services = { gitService: {
    forgeListPullRequests: async () => ({ ok: true, value: [pr] }),
    forgeGetPullRequest: async () => ({ ok: true, value: { pullRequest: pr, actions: ["read", "edit", "approve", "request-changes", "line-comment"] } }),
    forgeReferenceSuggestions: (request: ForgeReferenceRequest) => { requests.push(request); return search(request); },
    forgeCreatePullRequest: async (request: unknown) => { posts.push(request); return { ok: true, value: pr }; },
    forgeEditPullRequest: async (request: unknown) => { posts.push(request); return { ok: true, value: { message: "Saved." } }; },
    forgeReviewPullRequest: async (request: unknown) => { posts.push(request); return { ok: true, value: { message: "Sent." } }; },
    forgeCommentOnLine: async (request: unknown) => { posts.push(request); return { ok: true, value: { message: "Sent." } }; },
    editPullRequest: async (request: unknown) => { posts.push(request); return { ok: true, value: {} }; },
    getPullRequestReviewDiff: async () => ({ ok: false, error: { message: "Synthetic diff unavailable" } }),
    submitPullRequestReview: async (request: unknown) => { posts.push(request); return { ok: true, value: {} }; },
  } } as unknown as IServiceAccessor;
  const render = async (identity = "/w", child?: React.ReactNode) => {
    await act(async () => root.render(<ServiceProvider services={services}>{child ?? <ForgePullRequestPanel workspacePath="/w" workspaceIdentity={identity} info={info} branchName="feature" />}</ServiceProvider>));
    await tick();
  };
  const q = (id: string) => doc.querySelector(`[data-testid="${id}"]`) as HTMLElement;
  const click = async (id: string) => { await act(async () => q(id).click()); await tick(); };
  await render();
  return { requests, posts, services, render, q, click,
    setSearch: (next: typeof search) => { search = next; },
    field: () => doc.querySelector("textarea") as HTMLTextAreaElement,
    options: () => [...doc.querySelectorAll('[role="option"]')],
    close: () => act(async () => root.unmount()),
  };
}

test("production forge description/review/line fields insert through keyboard and pointer, posting stays separate", async () => {
  const f = await fixture();
  try {
    assert.equal(f.requests.length, 0, "no lookup on mount");
    await f.click("forge-pr-new");
    await type(f.field(), "Prefix @adSuffix tail", 10);
    await tick(280);
    assert.equal(f.requests.at(-1)?.query, "ad");
    assert.equal(f.field().getAttribute("aria-controls"), doc.querySelector('[role="listbox"]')?.id);
    await act(async () => { key(f.field(), "ArrowDown"); });
    await act(async () => { assert.equal(key(f.field(), "Enter").defaultPrevented, true); });
    assert.equal(f.field().value, "Prefix @adam tail");
    assert.equal(f.field().selectionStart, 12);
    assert.equal(f.posts.length, 0);
    // Move the caret into the selected token with an explicit replacement edit.
    await type(f.field(), "See #12 tomorrow", 6, 7);
    await tick(280);
    await act(async () => {
      const option = f.options()[0] as HTMLElement;
      const down = new testDom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true });
      option.dispatchEvent(down); assert.equal(down.defaultPrevented, true);
      option.dispatchEvent(new testDom.window.MouseEvent("mouseup", { bubbles: true })); option.click();
    });
    assert.equal(f.field().value, "See #125 tomorrow");
    assert.equal(doc.activeElement, f.field());
    assert.equal(f.posts.length, 0);
    await type(f.field(), "Fix #12.", 7); await tick(280);
    await act(async () => { key(f.field(), "Enter"); });
    assert.equal(f.field().value, "Fix #125.", "punctuation outside the token survives");
    await f.click("forge-pr-row"); await f.click("forge-pr-edit");
    await type(f.field(), "Edit !5"); await tick(280);
    await act(async () => { key(f.field(), "Enter"); });
    assert.equal(f.field().value, "Edit !125");
    assert.equal(f.posts.length, 0);
    await f.click("forge-pr-edit-submit");
    assert.equal(f.posts.length, 1);
    assert.equal((f.posts[0] as { body: string }).body, "Edit !125");
    await f.click("forge-pr-review");
    await type(f.field(), "Review @ad"); await tick(280);
    await act(async () => { (f.options()[0] as HTMLElement).click(); });
    assert.equal(f.field().value, "Review @ada");
    assert.equal(f.posts.length, 1);
    await f.click("forge-pr-review-submit"); assert.equal(f.posts.length, 2);
    await f.click("forge-pr-line");
    await type(f.field(), "Line #12"); await tick(280);
    await act(async () => { key(f.field(), "Enter"); });
    assert.equal(f.field().value, "Line #125"); assert.equal(f.posts.length, 2);
  } finally { await f.close(); }
});

test("mounted field excludes Markdown, code, email, C#, images and preserves native modified keys and IME", async () => {
  const f = await fixture();
  try {
    await f.click("forge-pr-new");
    for (const text of ["a@ad", "C#ad", "# Heading @ad", "> ## Heading @ad", "- # Heading @ad", "`@ad", "``code @ad", "```ts\n@ad", "```js\n```still-code\n@ad", "> ```\n> @ad", "```js\n> ```\n@ad", "> ```js\n> > ```\n> @ad", "~~~\n#12", "    @ad", "![image @ad", "[link](https://x/@ad", "\\@ad", "$ad", "# Heading #12", "![image](https://host/#12", "\t!5"]) {
      await type(f.field(), text); await tick(265);
      assert.equal(f.options().length, 0, text);
    }
    assert.equal(f.requests.length, 0);
    await type(f.field(), "![image @ad](asset.png)", 11); await tick(265);
    assert.equal(f.requests.length, 0, "image alt text with caret inside token");
    await type(f.field(), "`code @ad` after", 9); await tick(265);
    assert.equal(f.requests.length, 0, "closed inline code with caret inside token");
    await type(f.field(), "@ad"); await tick(280);
    for (const extra of [{ ctrlKey: true }, { metaKey: true }, { shiftKey: true }, { altKey: true }]) {
      await act(async () => assert.equal(key(f.field(), "Enter", extra).defaultPrevented, false));
    }
    await act(async () => { assert.equal(key(f.field(), "Tab").defaultPrevented, false); key(f.field(), "Escape"); });
    assert.equal(f.options().length, 0); await tick(280); assert.equal(f.requests.length, 1);
    await act(async () => assert.equal(key(f.field(), "Enter").defaultPrevented, false));
    await act(async () => f.field().dispatchEvent(new testDom.window.CompositionEvent("compositionstart", { bubbles: true })));
    await type(f.field(), "@ada"); await tick(280);
    await act(async () => assert.equal(key(f.field(), "Enter", { isComposing: true }).defaultPrevented, false));
    assert.equal(f.requests.length, 1);
    await act(async () => f.field().dispatchEvent(new testDom.window.CompositionEvent("compositionend", { bubbles: true })));
    await tick(280); assert.equal(f.requests.length, 2); assert.equal(f.posts.length, 0);
    await type(f.field(), "@ad"); await type(f.field(), "@ada"); await type(f.field(), "@adam");
    await tick(280); assert.equal(f.requests.length, 3, "debounce collapses edits");
    await act(async () => { f.field().setSelectionRange(0, 0); doc.dispatchEvent(new testDom.window.Event("selectionchange", { bubbles: true })); });
    assert.equal(f.options().length, 0);
  } finally { await f.close(); }
});

test("valid fence closure and leaving a quoted container permit completion in ordinary prose", async () => {
  const f = await fixture();
  try {
    await f.click("forge-pr-new");
    for (const text of ["```js\ncode\n```\n@ad", "> ```\n> code\n> ```\n@ad", "> ```\n> code\n\n@ad"]) {
      const before = f.requests.length;
      await type(f.field(), text);await tick(280);
      assert.equal(f.requests.length, before + 1);
      assert.ok(f.options().length > 0);
    }
    assert.equal(f.posts.length, 0);
  } finally { await f.close(); }
});

test("late successes/errors cannot cross project, field or newer edit; source errors retain drafts", async () => {
  const f = await fixture();
  try {
    await f.click("forge-pr-new");
    let resolve!: (value: unknown) => void;
    f.setSearch(() => new Promise((done) => { resolve = done; }));
    await type(f.field(), "@ad"); await tick(280);
    await f.render("remote:ssh:other:/w");
    await type(f.field(), "Project B");
    await act(async () => resolve({ ok: true, value: [{ token: "@ada", label: "Old project" }] }));
    assert.equal(f.field().value, "Project B"); assert.equal(f.options().length, 0);
    f.setSearch(async () => ({ ok: false, error: { code: "network", message: "Synthetic failure" } }));
    await type(f.field(), "Keep @ad"); await tick(280);
    assert.equal(f.requests.at(-1)?.workspaceIdentity, "remote:ssh:other:/w");
    assert.equal(f.field().value, "Keep @ad"); assert.match(doc.querySelector('[role="status"]')?.textContent ?? "", /draft is unchanged/);
    f.setSearch(async () => { throw new Error("Synthetic source rejection"); });
    await type(f.field(), "Rejected @ad"); await tick(280);
    assert.equal(f.field().value, "Rejected @ad");
    assert.match(f.field().parentElement?.textContent ?? "", /draft is unchanged/);
    f.setSearch(() => new Promise((done) => { resolve = done; }));
    await type(f.field(), "@ad"); await tick(280);
    await type(f.field(), "New edit");
    await act(async () => resolve({ ok: false, error: { message: "Late failure" } }));
    assert.equal(f.field().parentElement?.querySelector('[role="status"]'), null); assert.equal(f.field().value, "New edit");
    await type(f.field(), "@ad"); await tick(280);
    await f.click("forge-pr-row"); await f.click("forge-pr-review");
    await type(f.field(), "Other field");
    await act(async () => resolve({ ok: true, value: [{ token: "@ada", label: "Old field" }] }));
    assert.equal(f.field().value, "Other field"); assert.equal(f.options().length, 0); assert.equal(f.posts.length, 0);
  } finally { await f.close(); }
});

test("GitHub edit and review production dialogs use the same completion path without advancing confirmation", async () => {
  const f = await fixture();
  try {
    await f.render("/w", <EditPullRequestDialog open onOpenChange={() => {}} workspacePath="/w" number={5}
      currentTitle="Title" currentBody="Body" onSaved={() => {}} />);
    await type(f.field(), "GitHub @ad"); await tick(280);
    await act(async () => { key(f.field(), "Enter"); });
    assert.equal(f.field().value, "GitHub @ada"); assert.equal(f.posts.length, 0);
    assert.equal(doc.querySelector('[data-testid="git-pr-edit-confirm"]'), null);
    f.setSearch(async () => ({ ok: true, value: [] }));
    await type(f.field(), "Ordinary !5"); await tick(280);
    await act(async () => assert.equal(key(f.field(), "Enter").defaultPrevented, false));
    assert.equal(f.field().value, "Ordinary !5"); assert.equal(f.posts.length, 0);
    f.setSearch(async (request) => ({ ok: true, value: [{ token: `${request.sigil}125`, label: "Issue" }] }));
    await f.render("/w", <SubmitPullRequestReviewDialog open onOpenChange={() => {}} workspacePath="/w" number={5}
      headSha={"a".repeat(40)} onSubmitted={() => {}} />);
    await type(f.field(), "Review #12"); await tick(280);
    await act(async () => { key(f.field(), "Enter"); });
    assert.equal(f.field().value, "Review #125"); assert.equal(f.posts.length, 0);
    assert.equal(doc.querySelector('[data-testid="git-pr-review-confirm"]'), null);
  } finally { await f.close(); }
});
