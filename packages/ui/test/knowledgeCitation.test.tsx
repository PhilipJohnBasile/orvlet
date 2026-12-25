import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { CitationCheckResult, KnowledgeCitationSource } from "@orvlet/shared/citation-check";
import { CitationCheckCard } from "../src/citation-check/CitationCheckCard.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { SessionAnnotationsProvider, type SessionAnnotationsContextValue } from "../src/v4/SessionAnnotationsContext.js";

const source: KnowledgeCitationSource = { collectionId: "kc_12345678", collectionName: "Global manuals", path: "/outside/manual.pdf", indexRevision: "a".repeat(64), sourceSha256: "b".repeat(64), chunkOrdinal: 2, page: 3, startLine: 4, endLine: 6 };
const answer = "See /outside/manual.pdf, page 3, lines 4–6.";
const result: CitationCheckResult = { version: 1, messageId: "answer1", answerRevision: "c".repeat(64), checkedAt: 1, truncated: false, counts: { verified: 1, changed: 0, notFound: 0 }, citations: [{ id: "c1", kind: "knowledge", path: source.path, page: 3, line: 4, endLine: 6, status: "verified", detail: "Indexed snapshot", knowledgeSource: source }] };
const snapshot = { status: "chunks", collectionId: source.collectionId, collectionName: source.collectionName, revision: source.indexRevision, indexedAt: 1, chunkingVersion: 1, offset: 1, total: 2, nextOffset: null, file: { path: source.path, kind: "pdf", sha256: source.sourceSha256, chunks: 2, pageCount: 3 }, chunks: [{ ordinal: 2, page: 3, startLine: 4, endLine: 6, text: "Literal <script>cannot execute</script> passage." }] };
const flush = async () => { for (let i = 0; i < 3; i++) await act(async () => new Promise((resolve) => setTimeout(resolve, 5))); };

async function fixture(t: test.TestContext, options: { inspect?: () => Promise<unknown>; check?: (request: Record<string, unknown>) => Promise<CitationCheckResult> } = {}) {
  const calls: Record<string, unknown>[] = [];
  const inspections: Record<string, unknown>[] = [];
  let change = () => {};
  let disposed = false;
  const services = { orvletAgentService: { checkCitations: async (request: Record<string, unknown>) => { calls.push(request); return options.check ? options.check(request) : result; } }, knowledgeService: { inspect: async (request: Record<string, unknown>) => { inspections.push(request); return options.inspect ? options.inspect() : snapshot; }, onDidChangeCollections: (listener: () => void) => { change = listener; return { dispose: () => { disposed = true; } }; } } } as unknown as IServiceAccessor;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const render = async (taskId = "task1", text = answer) => {
    await act(async () => root.render(<ServiceProvider services={services}><SessionAnnotationsProvider value={{ taskId, workspacePath: "/project", workspaceIdentity: "local:worktree", remoteSessionId: "session-on-host" } as SessionAnnotationsContextValue}><CitationCheckCard turnId="turn1" answerText={text} autoCheck onOpenFile={() => { throw new Error("Knowledge must not use arbitrary filesystem navigation"); }} /></SessionAnnotationsProvider></ServiceProvider>));
    await flush();
  };
  await render();
  t.after(async () => { await act(async () => root.unmount()); });
  const expand = async () => { const button = container.querySelector<HTMLButtonElement>("button[aria-expanded=false]"); if (button) await act(async () => button.click()); await flush(); };
  const open = async () => { await expand(); await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=citation-check-open-knowledge]")!.click()); await flush(); };
  return { container, calls, inspections, render, open, expand, change: async () => { await act(async () => change()); }, get disposed() { return disposed; } };
}

test("global PDF citation opens a literal indexed page through revision-fenced owner inspection", async (t) => {
  const f = await fixture(t);
  await f.open();
  assert.equal(f.calls.length, 3, "opening fences the persisted turn before and after index inspection");
  assert.equal(f.calls[1]?.expectedRevision, result.answerRevision);
  assert.equal(f.calls[1]?.remoteSessionId, "session-on-host");
  assert.deepEqual(f.inspections[0], { workspace: { workspacePath: "/project", workspaceIdentity: "local:worktree", remoteSessionId: "session-on-host" }, collectionId: source.collectionId, filePath: source.path, revision: source.indexRevision, offset: 1, limit: 1 });
  assert.match(f.container.textContent!, /Page 3 · Lines 4–6/u);
  assert.match(f.container.textContent!, /Literal <script>cannot execute<\/script>/u);
  assert.equal(f.container.querySelector("script"), null);
  assert.equal(f.container.querySelector("[data-testid=citation-check-open]"), null);
  await f.change();
  assert.match(f.container.textContent!, /knowledge collection changed/u);
  assert.doesNotMatch(f.container.textContent!, /Literal <script>/u);
});

test("stale, revoked or malformed index snapshots never display passage text", async (t) => {
  const f = await fixture(t, { inspect: async () => ({ ...snapshot, revision: "invalid", chunks: [{ ...snapshot.chunks[0], text: "REFUSED CONTENT" }] }) });
  await f.open();
  assert.match(f.container.textContent!, /unavailable or changed/u);
  assert.doesNotMatch(f.container.textContent!, /REFUSED CONTENT/u);
});

test("an edited stored turn refuses navigation before any index read", async (t) => {
  const f = await fixture(t, { check: async (request) => { if (request.expectedRevision) throw new Error("answer changed"); return result; } });
  await f.open();
  assert.equal(f.inspections.length, 0);
  assert.match(f.container.textContent!, /unavailable or changed/u);
});

test("an answer edited during the navigation read is rejected by the final stored-turn fence", async (t) => {
  let edited = false;
  const f = await fixture(t, {
    check: async (request) => { if (request.expectedRevision && edited) throw new Error("edited during read"); return result; },
    inspect: async () => { edited = true; return snapshot; },
  });
  await f.open();
  assert.equal(f.inspections.length, 1);
  assert.match(f.container.textContent!, /unavailable or changed/u);
  assert.doesNotMatch(f.container.textContent!, /Literal <script>/u);
});

test("a well-formed response from another revision is refused", async (t) => {
  const f = await fixture(t, { inspect: async () => ({ ...snapshot, revision: "d".repeat(64) }) });
  await f.open();
  assert.match(f.container.textContent!, /unavailable or changed/u);
  assert.doesNotMatch(f.container.textContent!, /Literal <script>/u);
});

test("closing an in-flight passage drops the late response and releases its change subscription", async (t) => {
  let resolve!: (value: unknown) => void;
  const f = await fixture(t, { inspect: () => new Promise((done) => { resolve = done; }) });
  await f.open();
  const close = [...f.container.querySelectorAll<HTMLButtonElement>("button")].find((button) => button.textContent === "Close passage")!;
  await act(async () => close.click());
  await act(async () => resolve(snapshot)); await flush();
  assert.equal(f.disposed, true);
  assert.equal(f.container.querySelector("[aria-label='Indexed knowledge passage']"), null);
});

test("workspace/task switch drops late citation responses and old indexed navigation", async (t) => {
  let resolve!: (value: CitationCheckResult) => void;
  const f = await fixture(t, { check: async (request) => request.sessionId === "task1" ? new Promise((done) => { resolve = done; }) : { ...result, citations: [], counts: { verified: 0, changed: 0, notFound: 0 } } });
  await f.render("task2");
  await act(async () => resolve(result)); await flush(); await f.expand();
  assert.match(f.container.textContent!, /No references/u);
  assert.equal(f.container.querySelector("[data-testid=citation-check-open-knowledge]"), null);
});
