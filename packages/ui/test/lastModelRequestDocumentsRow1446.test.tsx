import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { LastModelRequestResult } from "@orvlet/shared/last-model-request";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { LastModelRequestDialogHost } from "../src/session-diagnostics/LastModelRequestDialog.js";
import { ContextUsageDialog } from "../src/session-diagnostics/ContextUsageDialog.js";
import { useLastModelRequestStore } from "../src/store/lastModelRequestStore.js";
import { testDom } from "./domGlobals.js";

const result = (sessionId: string, marker: string): LastModelRequestResult => ({ sessionId, request: {
  purpose: "agent_step", providerId: "synthetic", capturedAt: "2026-10-02T00:00:00Z", method: "POST", url: "http://127.0.0.1/fixture", headers: {}, body: { marker }, bodyTruncated: false,
  documents: { omitted: 0, entries: [{ sourcePath: `/fixture/${marker}.md`, activation: "manual", activationReason: "Explicit user rule mention", state: "included", reason: "Exact wire input", sliceRevision: "a".repeat(64) }] },
} });
const flush = async () => { await act(async () => new Promise((resolve) => setTimeout(resolve, 0))); };
const text = () => testDom.window.document.body.textContent ?? "";

function fixture(read: (params: Record<string, unknown>) => Promise<LastModelRequestResult>) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const calls: Record<string, unknown>[] = [];
  function service(handler = read) { return { orvletAgentService: { readLastModelRequest: (params: Record<string, unknown>) => { calls.push(params); return handler(params); } } } as unknown as IServiceAccessor; }
  const render = async (accessor = service()) => { await act(async () => root.render(<ServiceProvider services={accessor}><LastModelRequestDialogHost /></ServiceProvider>)); };
  const open = async (taskId = "task", identity = "remote:one", remoteSessionId = "connection-one") => { await act(async () => useLastModelRequestStore.getState().open({ taskId, workspacePath: "/same/path", workspaceIdentity: identity, remoteSessionId })); };
  const close = async () => { await act(async () => useLastModelRequestStore.getState().close()); await act(async () => root.unmount()); container.replaceChildren(); };
  return { root, container, calls, service, render, open, close };
}

test("ordinary inspector entry shows bounded receipts and preserves remote session and workspace identity", async () => {
  const f = fixture(async (params) => result(String(params.sessionId), "current"));
  try {
    await f.render(); await f.open(); await flush();
    assert.deepEqual(f.calls[0], { sessionId: "task", workspacePath: "/same/path", workspaceIdentity: "remote:one", remoteSessionId: "connection-one" });
    assert.match(text(), /current\.md/);
    assert.ok(testDom.window.document.querySelector('[data-request-document-state="included"]'));
    assert.match(text(), /Rendered slice/);
  } finally { await f.close(); }
});

test("same-path task/remote owner switch and close discard late completions", async () => {
  const pending: Array<(value: LastModelRequestResult) => void> = [];
  const f = fixture(async () => new Promise((resolve) => pending.push(resolve)));
  try {
    const accessor = f.service(); await f.render(accessor); await f.open("old");
    await f.open("new", "remote:two", "connection-two");
    assert.ok(!text().includes("old.md"));
    await act(async () => pending[0]!(result("old", "old"))); await flush();
    assert.ok(!text().includes("old.md"));
    await act(async () => pending[1]!(result("new", "new"))); await flush();
    assert.match(text(), /new\.md/);
    await f.open("closed");
    await act(async () => useLastModelRequestStore.getState().close());
    await act(async () => pending[2]!(result("closed", "closed"))); await flush();
    assert.equal(testDom.window.document.querySelector('[data-last-model-request-dialog]'), null);
  } finally { await f.close(); }
});

test("service replacement hides existing data and refuses a result belonging to another task", async () => {
  const f = fixture(async (params) => result(String(params.sessionId), "oldservice"));
  try {
    await f.render(); await f.open(); await flush(); assert.match(text(), /oldservice\.md/);
    let finish!: (value: LastModelRequestResult) => void;
    await f.render(f.service(async () => new Promise((resolve) => { finish = resolve; })));
    assert.ok(!text().includes("oldservice.md"));
    await act(async () => finish(result("another-task", "wrong"))); await flush();
    assert.match(text(), /belongs to another task/);
    assert.ok(!text().includes("wrong.md"));
  } finally { await f.close(); }
});

test("context diagnostics opens the same inspector target without changing the draft or sending a request", async () => {
  const f = fixture(async (params) => result(String(params.sessionId), "context"));
  try {
    const target = { taskId: "context-task", workspacePath: "/same/path", workspaceIdentity: "remote:two", remoteSessionId: "connection-two" };
    await act(async () => f.root.render(<ServiceProvider services={f.service()}><ContextUsageDialog open onOpenChange={() => {}} usage={null} requestTarget={target} /><LastModelRequestDialogHost /></ServiceProvider>));
    const button = testDom.window.document.querySelector<HTMLButtonElement>('[data-context-document-inspector]'); assert.ok(button);
    await act(async () => button.click()); await flush();
    assert.deepEqual(useLastModelRequestStore.getState().target, target);
    assert.equal(f.calls.length, 1);
    assert.match(text(), /context\.md/);
  } finally { await f.close(); }
});
