// A finishing action closes only the form that started it (specs/source-control-forges.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { ForgePullRequest, ForgeRepositoryInfo } from "@orvlet/shared";
import { ForgePullRequestPanel, modeAfterAction } from "../src/ForgePullRequestPanel.js";
import { ServiceProvider } from "../src/hooks/useServices.js";

const PR: ForgePullRequest = {
  kind: "gitea", host: "forge.test", number: 5, title: "T", body: "B", state: "open", draft: false, url: "https://forge.test/o/r/pulls/5",
  sourceBranch: "f", targetBranch: "main", author: "a", reviewers: [], mergeable: true, headSha: "a".repeat(40), updatedAt: null,
};
const INFO: ForgeRepositoryInfo = { kind: "gitea", host: "forge.test", path: "o/r", capabilities: ["read"], status: null };

test("modeAfterAction closes only the form that started the action", () => {
  assert.equal(modeAfterAction("edit", "edit"), null);
  assert.equal(modeAfterAction("reviewers", "edit"), "reviewers");
  assert.equal(modeAfterAction(null, "edit"), null);
  assert.equal(modeAfterAction("merge", null), "merge");
});

test("opening Request reviewers while an edit finishes keeps the reviewers form", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let finishEdit: () => void = () => undefined;
  const services = {
    gitService: {
      forgeListPullRequests: async () => ({ ok: true, value: [PR] }),
      forgeGetPullRequest: async () => ({ ok: true, value: { pullRequest: PR, actions: ["read", "edit", "request-reviewers"] } }),
      forgeEditPullRequest: () => new Promise((resolve) => { finishEdit = () => resolve({ ok: true, value: { url: null, message: "Saved." } }); }),
    },
  } as unknown as IServiceAccessor;
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const flush = () => act(async () => { await new Promise((r) => setTimeout(r, 0)); });
  try {
    await act(async () => root.render(
      <ServiceProvider services={services}><ForgePullRequestPanel workspacePath="/w" info={INFO} /></ServiceProvider>,
    ));
    await flush();
    await act(async () => { q("forge-pr-row")!.click(); });
    await flush();
    await act(async () => { q("forge-pr-edit")!.click(); });
    await act(async () => { (q("forge-pr-edit-form") as HTMLFormElement).requestSubmit(); });
    // The edit is in flight. The user opens Request reviewers meanwhile.
    await act(async () => { q("forge-pr-reviewers")!.click(); });
    assert.ok(q("forge-pr-reviewers-form"), "reviewers form is open");
    await act(async () => { finishEdit(); });
    await flush();
    assert.ok(q("forge-pr-reviewers-form"), "the finished edit did not close the reviewers form");
    assert.equal(q("forge-pr-edit-form"), null, "the edit form closed after its own action");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Edit cannot accept a draft while a prior mutation refresh owns its title and description", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let finishEdit!: () => void;
  let finishRefresh!: () => void;
  let reads = 0;
  const updated = { ...PR, title: "Saved title", body: "Saved body" };
  const detail = (pr: ForgePullRequest) => ({ ok: true, value: { pullRequest: pr, actions: ["read", "edit", "request-reviewers"] } });
  const services = { gitService: {
    forgeListPullRequests: async () => ({ ok: true, value: [PR] }),
    forgeGetPullRequest: async () => ++reads === 1 ? detail(PR) : new Promise(resolve => { finishRefresh = () => resolve(detail(updated)); }),
    forgeEditPullRequest: () => new Promise(resolve => { finishEdit = () => resolve({ ok: true, value: { message: "Saved." } }); }),
  } } as unknown as IServiceAccessor;
  const q = (id: string) => container.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
  const flush = () => act(async () => { await new Promise(resolve => setTimeout(resolve, 0)); });
  try {
    await act(async () => root.render(<ServiceProvider services={services}><ForgePullRequestPanel workspacePath="/w" info={INFO} /></ServiceProvider>));
    await flush();
    await act(async () => q("forge-pr-row")!.click());
    await flush();
    await act(async () => q("forge-pr-edit")!.click());
    await act(async () => (q("forge-pr-edit-form") as HTMLFormElement).requestSubmit());
    assert.equal((q("forge-pr-edit-title") as HTMLInputElement).disabled, true);
    assert.equal((q("forge-pr-edit-body") as HTMLTextAreaElement).disabled, true);
    assert.equal((q("forge-pr-reviewers") as HTMLButtonElement).disabled, false, "other forms keep their existing concurrency contract");
    await act(async () => finishEdit());
    await flush();
    assert.equal(q("forge-pr-edit-form"), null);
    assert.equal((q("forge-pr-edit") as HTMLButtonElement).disabled, true, "refresh still owns the edit seed");
    await act(async () => q("forge-pr-edit")!.click());
    assert.equal(q("forge-pr-edit-form"), null, "pending refresh cannot expose a draft that it will overwrite");
    await act(async () => finishRefresh());
    await flush();
    assert.equal((q("forge-pr-edit") as HTMLButtonElement).disabled, false);
    await act(async () => q("forge-pr-edit")!.click());
    assert.equal((q("forge-pr-edit-title") as HTMLInputElement).value, "Saved title");
    assert.equal((q("forge-pr-edit-body") as HTMLTextAreaElement).value, "Saved body");
  } finally { await act(async () => root.unmount()); }
});
