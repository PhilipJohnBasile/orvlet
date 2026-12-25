import assert from "node:assert/strict";
import test from "node:test";
import { act, createElement, useState } from "react";
import type { IGitService } from "@orvlet/services";
import type { GitWorktreeEntry, GitWorktreeParkingCaptureSummary, GitWorktreeParkingListResult, GitWorktreeParkingRecoveryResult } from "@orvlet/shared";
import { mountWithGitService } from "./gitGraphDomHarness.js";

const saved: GitWorktreeParkingCaptureSummary = {
  recoveryId: "35ec5a40-849c-46c7-9f6a-e7508d22b117", createdAt: "2026-10-03T10:00:00Z",
  branch: "orvlet/saved", sourceWorktreePath: "/worktrees/original", sourceWorkspaceIdentity: "/worktrees/original",
  state: "captured", reclaimAllowed: false,
};
const entry = { path: saved.sourceWorktreePath, branch: saved.branch, isManaged: true, isMain: false, locked: false, prunable: false, metadata: {} } as GitWorktreeEntry;
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => { resolve = done; });
  return { promise, resolve };
}
async function mount(service: Partial<IGitService>, identity?: string) {
  return await mountWithGitService(service as IGitService, async () => {
    const { useWorktreeParking } = await import("../src/git-action-menu/useWorktreeParking.js");
    const { GitPaneWorktreeRecovery } = await import("../src/GitPaneWorktreeRecovery.js");
    function View() {
      const [workspaceIdentity, setIdentity] = useState(identity);
      const parking = useWorktreeParking({ workspacePath: "/repo", workspaceIdentity });
      return createElement("div", null,
        createElement("button", { onClick: () => void parking.capture({ ...entry, isCurrent: true }) }, "Save recovery copy…"),
        createElement("button", { onClick: () => setIdentity("remote:new") }, "Switch identity"),
        createElement(GitPaneWorktreeRecovery, { parking }));
    }
    return createElement(View);
  });
}

test("recovery UI confirms each capture, forwards the target and retains original paths", async () => {
  const requests: unknown[] = [];
  const ui = await mount({
    listWorktreeParkingCaptures: async () => ({ captures: [saved], issues: [] }),
    prepareWorktreeParking: async (request) => { requests.push(request); return saved; },
  });
  try {
    await ui.settle(() => ui.text().includes("orvlet/saved"), "saved capture");
    await ui.click("Save recovery copy…");
    assert.equal(requests.length, 0);
    const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
    assert.match(useConfirmDialogStore.getState().pendingRequest?.description ?? "", /original checkout and branch are retained/i);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(false));
    assert.equal(requests.length, 0);
    await ui.click("Save recovery copy…");
    await ui.confirmNext("git-worktree-recovery-confirm");
    await ui.settle(() => ui.text().includes("Saved recovery copy."), "capture result");
    assert.deepEqual(requests, [{ workspacePath: "/repo", worktreePath: saved.sourceWorktreePath, confirm: true }]);
    assert.match(ui.text(), /Original checkout retained: \/worktrees\/original/);
    assert.match(ui.text(), /do not reclaim disk space/);
  } finally { await ui.unmount(); }
});

test("remote lists preserve identity, display incomplete paths, and refuse local recovery actions", async () => {
  const requests: unknown[] = [];
  const partial = { ...saved, recoveryId: "c1ca2a4d-bde6-4dad-9b0d-e0c73beec482", state: "incomplete" as const, recoveredWorktreePath: "/worktrees/partial" };
  const ui = await mount({
    listWorktreeParkingCaptures: async (request) => {
      assert.deepEqual(request, { workspacePath: "/repo", workspaceIdentity: "remote:old" });
      return { captures: [saved, partial], issues: [{ recoveryId: "bad", message: "Retained data could not be verified." }] };
    },
    recoverWorktreeParking: async (request) => {
      requests.push(request);
      return { recoveryId: saved.recoveryId, checkout: { worktreePath: "/worktrees/recovered", branch: "orvlet/recovered" }, alreadyRecovered: false, reclaimAllowed: false } as GitWorktreeParkingRecoveryResult;
    },
  }, "remote:old");
  let opened = 0;
  ui.dom.window.addEventListener("orvlet:open-worktree-task", () => { opened += 1; });
  try {
    await ui.settle(() => ui.text().includes("/worktrees/partial"), "incomplete path");
    const rows = ui.body().querySelectorAll('[data-testid="git-worktree-recovery-copy"]');
    assert.equal((rows[1]!.querySelector("button") as HTMLButtonElement).disabled, true);
    assert.match(ui.text(), /Retained data could not be verified/);
    assert.equal((rows[0]!.querySelector("button") as HTMLButtonElement).disabled, true);
    await ui.clickElement(rows[0]!.querySelector("button")!);
    assert.equal(requests.length, 0);
    assert.equal(opened, 0);
  } finally { await ui.unmount(); }
});

test("same-path identity changes discard pending confirmations and stale listing replies", async () => {
  const oldList = deferred<GitWorktreeParkingListResult>();
  let captures = 0;
  const ui = await mount({
    listWorktreeParkingCaptures: async (request) => !request.workspaceIdentity ? await oldList.promise : { captures: [], issues: [] },
    prepareWorktreeParking: async () => { captures += 1; return saved; },
  });
  try {
    await ui.click("Save recovery copy…");
    await ui.click("Switch identity");
    await ui.confirmNext("git-worktree-recovery-confirm");
    await act(async () => oldList.resolve({ captures: [saved], issues: [] }));
    await ui.settle(() => ui.text().includes("No saved recovery copies."), "new identity list");
    assert.equal(captures, 0);
    assert.equal(ui.text().includes("orvlet/saved"), false);
  } finally { await ui.unmount(); }
});

test("stale recovery replies cannot publish feedback or open a task after workspace changes", async () => {
  const recovered = deferred<GitWorktreeParkingRecoveryResult>();
  let requested = false;
  const ui = await mount({
    listWorktreeParkingCaptures: async (request) => ({ captures: request.workspaceIdentity ? [] : [saved], issues: [] }),
    recoverWorktreeParking: async () => { requested = true; return await recovered.promise; },
  });
  let opened = 0;
  ui.dom.window.addEventListener("orvlet:open-worktree-task", () => { opened += 1; });
  try {
    await ui.settle(() => Boolean(ui.button("Recover copy…")), "recover action");
    await ui.click("Recover copy…");
    await ui.confirmNext("git-worktree-recovery-confirm");
    await ui.settle(() => requested, "recovery request");
    await ui.click("Switch identity");
    await act(async () => recovered.resolve({ recoveryId: saved.recoveryId, checkout: { worktreePath: "/worktrees/stale", branch: "orvlet/stale" }, alreadyRecovered: false, reclaimAllowed: false } as GitWorktreeParkingRecoveryResult));
    await ui.settle(() => ui.text().includes("No saved recovery copies."), "new list");
    assert.equal(opened, 0);
    assert.equal(ui.text().includes("/worktrees/stale"), false);
  } finally { await ui.unmount(); }
});

test("confirmed verified local recovery opens the returned new checkout only after success", async () => {
  const reply = deferred<GitWorktreeParkingRecoveryResult>();
  const requests: unknown[] = [];
  const ui = await mount({
    listWorktreeParkingCaptures: async () => ({ captures: [saved], issues: [] }),
    recoverWorktreeParking: async (request) => { requests.push(request); return await reply.promise; },
  });
  const opened: unknown[] = [];
  ui.dom.window.addEventListener("orvlet:open-worktree-task", (event) => opened.push((event as CustomEvent).detail));
  try {
    await ui.settle(() => Boolean(ui.button("Recover copy…")), "recover action");
    await ui.click("Recover copy…");
    assert.equal(requests.length, 0);
    await ui.confirmNext("git-worktree-recovery-confirm");
    await ui.settle(() => requests.length === 1, "recovery requested");
    assert.deepEqual(requests, [{ workspacePath: "/repo", recoveryId: saved.recoveryId, confirm: true }]);
    assert.equal(opened.length, 0);
    assert.equal((ui.body().querySelector('[data-testid="git-worktree-recovery-copy"] button') as HTMLButtonElement).disabled, true);
    await act(async () => reply.resolve({ recoveryId: saved.recoveryId, checkout: { worktreePath: "/worktrees/new", branch: "orvlet/new" }, alreadyRecovered: false, reclaimAllowed: false } as GitWorktreeParkingRecoveryResult));
    await ui.settle(() => opened.length === 1, "new checkout navigation");
    assert.deepEqual(opened, [{ worktreePath: "/worktrees/new" }]);
    assert.match(ui.text(), /Original checkout retained: \/worktrees\/original/);
  } finally { await ui.unmount(); }
});

test("failed recovery preserves its reported partial path and never navigates", async () => {
  let failed = false;
  const ui = await mount({
    listWorktreeParkingCaptures: async () => ({ captures: [{ ...saved, ...(failed ? { state: "incomplete", recoveredWorktreePath: "/worktrees/failed" } : {}) } as GitWorktreeParkingCaptureSummary], issues: [] }),
    recoverWorktreeParking: async () => { failed = true; throw new Error("Recovery incomplete; checkout retained at /worktrees/failed"); },
  });
  let opened = 0;
  ui.dom.window.addEventListener("orvlet:open-worktree-task", () => { opened += 1; });
  try {
    await ui.settle(() => Boolean(ui.button("Recover copy…")), "recover action");
    await ui.click("Recover copy…");
    await ui.confirmNext("git-worktree-recovery-confirm");
    await ui.settle(() => ui.text().includes("Incomplete checkout retained: /worktrees/failed"), "preserved failure");
    assert.match(ui.body().querySelector('[role="alert"]')?.textContent ?? "", /checkout retained at \/worktrees\/failed/);
    assert.equal(opened, 0);
  } finally { await ui.unmount(); }
});

test("incomplete recovery explicitly confirms verification and preserves refused data without navigation", async () => {
  const requests: unknown[] = [];
  const incomplete = { ...saved, state: "incomplete" as const, recoveredWorktreePath: "/worktrees/partial" };
  const ui = await mount({
    listWorktreeParkingCaptures: async () => ({ captures: [incomplete], issues: [] }),
    recoverWorktreeParking: async (request) => {
      requests.push(request);
      throw new Error("Verification refused: partial checkout retained at /worktrees/partial");
    },
  });
  let opened = 0;
  ui.dom.window.addEventListener("orvlet:open-worktree-task", () => { opened += 1; });
  try {
    await ui.settle(() => Boolean(ui.button("Verify recovery…")), "verification action");
    await ui.click("Verify recovery…");
    assert.equal(requests.length, 0);
    const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
    const confirmation = useConfirmDialogStore.getState().pendingRequest;
    assert.equal(confirmation?.title, "Verify recovery?");
    assert.equal(confirmation?.confirmLabel, "Verify recovery");
    assert.match(confirmation?.description ?? "", /saved changes are not applied again/);
    assert.match(confirmation?.description ?? "", /\/worktrees\/partial/);
    await ui.confirmNext("git-worktree-recovery-confirm");
    await ui.settle(() => ui.text().includes("Verification refused:"), "verification refusal");
    assert.deepEqual(requests, [{ workspacePath: "/repo", recoveryId: saved.recoveryId, confirm: true }]);
    assert.match(ui.text(), /Incomplete checkout retained: \/worktrees\/partial/);
    assert.match(ui.text(), /Original checkout: \/worktrees\/original/);
    assert.equal(opened, 0);
  } finally { await ui.unmount(); }
});

test("an interrupted Park offers Restore of the original checkout, not a recovery copy", async () => {
  const interrupted = { ...saved, state: "interrupted" as const };
  const restores: unknown[] = [];
  const recoveries: unknown[] = [];
  const ui = await mount({
    listWorktreeParkingCaptures: async () => ({ captures: [interrupted], issues: [] }),
    restoreParkedWorktree: async (request) => {
      restores.push(request);
      return { recoveryId: saved.recoveryId, checkout: { worktreePath: saved.sourceWorktreePath, branch: saved.branch }, alreadyRecovered: true, reclaimAllowed: false } as GitWorktreeParkingRecoveryResult;
    },
    recoverWorktreeParking: async (request) => { recoveries.push(request); throw new Error("not expected"); },
  });
  try {
    await ui.settle(() => Boolean(ui.button("Restore original checkout…")), "restore action");
    assert.match(ui.text(), /Park was interrupted/);
    assert.equal(ui.button("Recover copy…"), undefined);
    await ui.click("Restore original checkout…");
    await ui.confirmNext("git-worktree-recovery-confirm");
    await ui.settle(() => restores.length === 1, "restore requested");
    assert.deepEqual(restores, [{ workspacePath: "/repo", recoveryId: saved.recoveryId, confirm: true }]);
    assert.equal(recoveries.length, 0);
  } finally { await ui.unmount(); }
});
