import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { GitBatchRun, GitBatchTarget } from "@orvlet/shared";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { useConfirmDialogStore } from "../src/store/confirmDialogStore.js";
import { useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";
import { GitBatchButton } from "../src/git-batch/GitBatchDialog.js";
const flush = async () => { await act(async () => new Promise((resolve) => setTimeout(resolve, 5))); };
test("rendered batch selection requires confirmation and keeps independent success and failure after reopen", async () => {
  const calls: GitBatchRun[] = [], inspections: GitBatchTarget[] = [];
  const services = { gitService: {
    inspectBatchRepository: async (target: GitBatchTarget) => { inspections.push(target); return { target: { ...target, remoteName: target.remoteName ?? "origin" }, repoRoot: target.workspacePath, repositoryId: "a".repeat(64), stateHash: "b".repeat(64), branch: "main", upstreamBranch: "main", head: "c".repeat(40), remotes: ["origin"], pullBlocked: null }; },
    runBatchRepository: async (request: GitBatchRun) => { calls.push(request); if (request.workspacePath === "/second") throw new Error("Second Host failed"); return { action: request.action, repositoryId: "a".repeat(64), status: "completed", beforeHead: "c".repeat(40), afterHead: "d".repeat(40), message: "First repository completed" }; },
  } } as unknown as IServiceAccessor;
  const prior = useRemoteWorkspaceSessionStore.getState(); useRemoteWorkspaceSessionStore.setState({ baseServices: services });
  const container = testDom.window.document.getElementById("root")!, root = createRoot(container);
  const button = (label: string) => [...testDom.window.document.querySelectorAll<HTMLButtonElement>("button")].find((value) => value.textContent === label)!;
  try {
    await act(async () => root.render(<TabStoreProvider><GitBatchButton workspacePath="/first" additionalFolders={["/second"]} onChanged={() => {}} /></TabStoreProvider>));
    assert.equal(inspections.length, 0); await act(async () => button("Batch fetch / pull").click()); await flush();
    assert.equal(inspections.length, 2); assert.equal(button("Fetch selected").disabled, true); assert.equal(calls.length, 0);
    for (const checkbox of testDom.window.document.querySelectorAll<HTMLButtonElement>('[role="checkbox"]')) await act(async () => checkbox.click());
    await act(async () => button("Fetch selected").click()); assert.equal(calls.length, 0);
    assert.match(useConfirmDialogStore.getState().pendingRequest!.description!, /first.*second/);
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(false)); assert.equal(calls.length, 0);
    await act(async () => button("Fetch selected").click()); await act(async () => useConfirmDialogStore.getState().settleConfirmation(true)); await flush();
    assert.deepEqual(calls.map((c) => c.workspacePath), ["/first", "/second"]);
    assert.match(testDom.window.document.body.textContent!, /First repository completed/); assert.match(testDom.window.document.body.textContent!, /Second Host failed/);
    await act(async () => button("Close").click()); await act(async () => button("Batch fetch / pull").click()); await flush();
    assert.match(testDom.window.document.body.textContent!, /First repository completed/); assert.match(testDom.window.document.body.textContent!, /Second Host failed/); assert.equal(calls.length, 2);
  } finally { await act(async () => root.unmount()); useConfirmDialogStore.getState().settleConfirmation(false); useRemoteWorkspaceSessionStore.setState(prior); }
});
