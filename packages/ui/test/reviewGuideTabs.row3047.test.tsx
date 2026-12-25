import assert from "node:assert/strict";
import { act, createElement, useState } from "react";
import test from "node:test";
import type { IGitService } from "@orvlet/services";
import { mountWithGitService } from "./gitGraphDomHarness.js";

test("the pull request review surface exposes genuine Files and Guide tabs", async () => {
  let fileReads = 0;
  const git = {
    getReviewGuide: async () => ({ guide: null, currentHeadSha: "a".repeat(40), staleIds: [], headMoved: false }),
    getReviewGuideInstructions: async () => "Keep the guide short.",
    getPullRequestReviewFiles: async () => { fileReads += 1; return { ok: true, value: [{ path: "src/change.ts", viewedState: "UNVIEWED" }] }; },
  } as unknown as IGitService;
  const ui = await mountWithGitService(git, async () => {
    const { ReviewGuideDialog } = await import("../src/project-authoring/ReviewGuideDialog.js");
    return createElement(ReviewGuideDialog, { target: { workspacePath: "/fixture" }, number: 7, onClose: () => {} });
  });
  try {
    await ui.settle(() => Boolean(ui.body().querySelector('[data-testid="review-guide-empty"]')), "guide loaded");
    const guide = ui.body().querySelector('[role="tab"][data-testid="review-guide-tab"]');
    assert.ok(guide, "a Guide dialog alone does not implement the retained Guide tab");
    const files = ui.body().querySelector('[role="tab"][data-testid="review-guide-files-tab"]');
    assert.ok(files, "Files is a meaningful sibling for this exact pull request");
    assert.equal(guide.getAttribute("aria-selected"), "true");
    assert.equal(fileReads, 0, "guide opening does not fetch the other tab");
    const instructions = ui.body().querySelector('[data-testid="review-guide-instructions"]') as HTMLTextAreaElement;
    await ui.setValue(instructions, "Unsaved review instructions.");
    await act(async () => (files as HTMLElement).focus());
    await act(async () => {
      (guide as HTMLElement).focus();
      const KeyboardEvent = ui.body().ownerDocument.defaultView!.KeyboardEvent;
      guide.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
    await ui.settle(() => Boolean(ui.body().querySelector('[data-review-file="src/change.ts"]')), "actual changed file listed");
    assert.equal(fileReads, 1);
    assert.equal(files.getAttribute("aria-selected"), "true");
    await act(async () => (guide as HTMLElement).focus());
    await ui.clickElement(guide);
    assert.equal(guide.getAttribute("aria-selected"), "true");
    assert.equal(instructions.value, "Unsaved review instructions.", "switching tabs retains the user's draft");
    assert.equal(ui.body().ownerDocument.getElementById(guide.getAttribute("aria-controls")!)?.getAttribute("role"), "tabpanel");
  } finally {
    await ui.unmount();
  }
});

test("a guide write completing while Files is selected retains the file list", async () => {
  const write = deferred<ReturnType<typeof emptyView>>();
  const git = {
    getReviewGuide: async () => emptyView(),
    getReviewGuideInstructions: async () => "Instructions",
    generateReviewGuide: () => write.promise,
    getPullRequestReviewFiles: async () => ({ ok: true, value: [{ path: "change.ts", viewedState: "UNVIEWED" }] }),
  } as unknown as IGitService;
  const ui = await mountWithGitService(git, async () => {
    const { ReviewGuideDialog } = await import("../src/project-authoring/ReviewGuideDialog.js");
    return createElement(ReviewGuideDialog, { target: { workspacePath: "/fixture" }, number: 7, onClose: () => {} });
  });
  try {
    await ui.settle(() => Boolean(ui.body().querySelector('[data-testid="review-guide-empty"]')), "guide loaded");
    await ui.clickElement(ui.body().querySelector('[data-testid="review-guide-generate"]')!);
    const filesTab = ui.body().querySelector('[data-testid="review-guide-files-tab"]') as HTMLElement;
    await act(async () => filesTab.focus());
    await ui.clickElement(filesTab);
    await ui.settle(() => Boolean(ui.body().querySelector('[data-review-file="change.ts"]')), "files loaded");
    await act(async () => write.resolve(emptyView()));
    assert.ok(ui.body().querySelector('[data-review-file="change.ts"]'));
  } finally { await ui.unmount(); }
});

const emptyView = () => ({ guide: null, currentHeadSha: "a".repeat(40), staleIds: [], headMoved: false });
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}

test("a late guide load cannot overwrite another pull request's instructions", async () => {
  const first = deferred<ReturnType<typeof emptyView>>();
  const git = {
    getReviewGuide: ({ number }: { number: number }) => number === 7 ? first.promise : Promise.resolve(emptyView()),
    getReviewGuideInstructions: async ({ workspacePath }: { workspacePath: string }) => `Instructions for ${workspacePath.split("/").at(-1)}`,
  } as unknown as IGitService;
  let select!: (number: number) => void;
  const ui = await mountWithGitService(git, async () => {
    const { ReviewGuideDialog } = await import("../src/project-authoring/ReviewGuideDialog.js");
    function Subject() {
      const [number, setNumber] = useState(7);
      select = setNumber;
      return createElement(ReviewGuideDialog, { target: { workspacePath: `/fixture/${number}` }, number, onClose: () => {} });
    }
    return createElement(Subject);
  });
  try {
    await act(async () => select(8));
    const instructions = () => ui.body().querySelector('[data-testid="review-guide-instructions"]') as HTMLTextAreaElement;
    await ui.settle(() => instructions().value === "Instructions for 8", "second pull request loaded");
    await act(async () => first.resolve(emptyView()));
    assert.equal(instructions().value, "Instructions for 8");
    assert.match(ui.text(), /pull request #8/u);
  } finally { await ui.unmount(); }
});

test("late changed files cannot replace the next pull request's Files panel", async () => {
  const first = deferred<{ ok: true; value: Array<{ path: string; viewedState: string }> }>();
  const git = {
    getReviewGuide: async () => emptyView(),
    getReviewGuideInstructions: async () => "Instructions",
    getPullRequestReviewFiles: ({ number }: { number: number }) => number === 7 ? first.promise : Promise.resolve({ ok: true, value: [{ path: "second.ts", viewedState: "UNVIEWED" }] }),
  } as unknown as IGitService;
  let select!: (number: number) => void;
  const ui = await mountWithGitService(git, async () => {
    const { ReviewGuideDialog } = await import("../src/project-authoring/ReviewGuideDialog.js");
    function Subject() {
      const [number, setNumber] = useState(7);
      select = setNumber;
      return createElement(ReviewGuideDialog, { target: { workspacePath: "/fixture" }, number, onClose: () => {} });
    }
    return createElement(Subject);
  });
  const openFiles = async () => {
    const guide = ui.body().querySelector('[data-testid="review-guide-tab"]') as HTMLElement;
    await act(async () => {
      guide.focus();
      const KeyboardEvent = ui.body().ownerDocument.defaultView!.KeyboardEvent;
      guide.dispatchEvent(new KeyboardEvent("keydown", { key: "ArrowRight", bubbles: true }));
    });
  };
  try {
    await ui.settle(() => Boolean(ui.body().querySelector('[data-testid="review-guide-empty"]')), "first guide loaded");
    await openFiles();
    await act(async () => select(8));
    await ui.settle(() => ui.text().includes("pull request #8"), "second pull request selected");
    await openFiles();
    await ui.settle(() => Boolean(ui.body().querySelector('[data-review-file="second.ts"]')), "second files loaded");
    await act(async () => first.resolve({ ok: true, value: [{ path: "first.ts", viewedState: "UNVIEWED" }] }));
    assert.ok(ui.body().querySelector('[data-review-file="second.ts"]'));
    assert.equal(ui.body().querySelector('[data-review-file="first.ts"]'), null);
  } finally { await ui.unmount(); }
});
