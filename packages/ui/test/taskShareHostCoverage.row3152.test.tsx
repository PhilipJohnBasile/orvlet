import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
const mounted = new Set<Root>();
function render(element: React.ReactNode) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container); mounted.add(root);
  act(() => root.render(element));
  return { unmount() { act(() => root.unmount()); mounted.delete(root); container.remove(); } };
}
function cleanup() { for (const root of mounted) act(() => root.unmount()); mounted.clear(); }
async function waitFor(assertion: () => void) {
  for (let i = 0; i < 100; i++) {
    await act(async () => { await new Promise((resolve) => setTimeout(resolve, 2)); });
    try { assertion(); return; } catch (error) { if (i === 99) throw error; }
  }
}
import { TaskShareAnswer } from "../src/task-share/TaskShareHost.js";
import { V4ConversationContext, type V4ConversationContextValue } from "../src/v4/V4ConversationContext.js";
import type { TaskShareReadRequest, TaskShareReadResult, TaskShareSnapshot } from "@orvlet/shared";

const cursor = { epoch: "epoch", revision: 1, seq: 1, upperRowId: 101, rowId: 1, textOffset: 8000, attachmentOffset: 20 };
const scope = { workspace: "remote:ssh:host:22:user:/same/path", remote: true, remoteSessionId: "ssh-session-1", taskId: "task" };
const page: TaskShareSnapshot = { taskId: "task", title: "Task", takenAt: 1, items: [{ kind: "user", id: 1, at: 1, text: "full continued text" }],
  attachments: [{ id: "r1-23", fileName: "large.bin", mime: "application/octet-stream", bytes: 9 * 1024 * 1024 }], olderItemsOmitted: false, cursor, nextCursor: null };

function context(overrides: Partial<V4ConversationContextValue> = {}) {
  let released = 0;
  const value = { layer: { acquire: () => ({ release: () => { released++; }, store: { getState: () => ({ snapshot: { sessionId: "task", rows: { window: [{ rowId: 101 }] } } }), subscribe: () => () => {} } }) },
    rowsRange: async () => ({ rows: [], atSeq: 1, atRevision: 1, atLogEpoch: "epoch", hasMore: false, sharePage: page,
      shareAttachmentTargets: [{ id: "r1-23", ref: "orvlet-artifact://task/stored", target: { rowId: 1, entityId: "message-1" }, attachmentIndex: 23 }] }),
    attachmentReadRange: async () => ({ bytes: new Uint8Array(4), totalBytes: page.attachments[0]!.bytes, mediaType: "application/octet-stream", binding: "fixed", nextOffset: 4 }), ...overrides } as unknown as V4ConversationContextValue;
  return { value, get released() { return released; } };
}
function mount(value: V4ConversationContextValue, request: TaskShareReadRequest, results: TaskShareReadResult[]) {
  return render(<V4ConversationContext.Provider value={value}><TaskShareAnswer request={request} title="Task" report={(r) => results.push(r)} onDone={() => {}} /></V4ConversationContext.Provider>);
}

test("row3152: production renderer answers Host history pages beyond its tail window", async () => {
  assert.ok(testDom.window); const calls: unknown[] = []; const results: TaskShareReadResult[] = [];
  const c = context(); const original = c.value.rowsRange!;
  c.value.rowsRange = async (params) => { calls.push(params); return original(params); };
  try {
    const view = mount(c.value, { kind: "snapshot", requestId: "page", shareId: "grant", scope, cursor }, results);
    await waitFor(() => assert.equal(results.length, 1));
    assert.deepEqual(calls, [{ sessionId: "task", limit: 1, sharePage: { cursor } }]); assert.deepEqual(results[0]?.snapshot, page);
    view.unmount(); assert.equal(c.released, 1);
  } finally { cleanup(); }
});

test("row3152: production renderer reads old attachment by Host target with range binding and verifies the final fence", async () => {
  const calls: unknown[] = []; const results: TaskShareReadResult[] = []; let pages = 0;
  const c = context(); const original = c.value.rowsRange!;
  c.value.rowsRange = async (params) => { pages++; return original(params); };
  c.value.attachmentReadRange = async (params) => { calls.push(params); return { bytes: new Uint8Array(4), totalBytes: page.attachments[0]!.bytes, mediaType: "application/octet-stream", binding: "fixed", nextOffset: 524292 }; };
  try {
    mount(c.value, { kind: "attachment", requestId: "range", shareId: "grant", scope, cursor, attachmentId: "r1-23", offset: 524288, binding: "fixed" }, results);
    await waitFor(() => assert.equal(results.length, 1));
    assert.equal(results[0]?.outcome, "done"); assert.equal(results[0]?.totalBytes, 9 * 1024 * 1024); assert.equal(pages, 2);
    const call = calls[0] as Record<string, unknown>; assert.equal(call.ref, "orvlet-artifact://task/stored"); assert.deepEqual(call.target, { rowId: 1, entityId: "message-1" }); assert.equal(call.binding, "fixed"); assert.equal(call.limit, 512 * 1024);
  } finally { cleanup(); }
});

test("row3152: production renderer denies a changed final fence and disposes a pending byte read", async () => {
  const results: TaskShareReadResult[] = []; let pages = 0; const c = context(); const original = c.value.rowsRange!;
  c.value.rowsRange = async (params) => { if (++pages > 1) throw new Error("Host epoch changed"); return original(params); };
  try {
    mount(c.value, { kind: "attachment", requestId: "stale", shareId: "grant", scope, cursor, attachmentId: "r1-23" }, results);
    await waitFor(() => assert.equal(results.length, 1)); assert.equal(results[0]?.outcome, "unavailable"); cleanup();
    results.length = 0; let resolve!: (v: Awaited<ReturnType<V4ConversationContextValue["attachmentReadRange"]>>) => void; let signal: AbortSignal | undefined;
    const d = context({ attachmentReadRange: async (params) => { signal = params.signal; return new Promise((r) => { resolve = r; }); } });
    const view = mount(d.value, { kind: "attachment", requestId: "dispose", shareId: "grant", scope, cursor, attachmentId: "r1-23" }, results);
    await waitFor(() => assert.ok(signal)); view.unmount(); assert.ok(signal?.aborted);
    resolve({ bytes: new Uint8Array(4), totalBytes: 9 * 1024 * 1024, mediaType: "application/octet-stream", binding: "fixed", nextOffset: 4 });
    await new Promise((r) => setTimeout(r, 0)); assert.deepEqual(results, []); assert.equal(d.released, 1);
  } finally { cleanup(); }
});

test("row3152: an unavailable attachment descriptor never triggers a byte read", async () => {
  const results: TaskShareReadResult[] = []; let reads = 0;
  const unavailable: TaskShareSnapshot = {
    ...page,
    attachments: [{ id: "r1-23", fileName: "legacy.png", mime: "image/png", bytes: 9 * 1024 * 1024, available: false }],
  };
  const c = context({
    rowsRange: async () => ({ rows: [], atSeq: 1, atRevision: 1, atLogEpoch: "epoch", hasMore: false, sharePage: unavailable, shareAttachmentTargets: [] }),
    attachmentReadRange: async () => { reads++; throw new Error("unavailable descriptors must not read bytes"); },
  });
  try {
    mount(c.value, { kind: "attachment", requestId: "missing", shareId: "grant", scope, cursor, attachmentId: "r1-23" }, results);
    await waitFor(() => assert.equal(results.length, 1));
    assert.equal(results[0]?.outcome, "unavailable");
    assert.equal(reads, 0);
  } finally { cleanup(); }
});
