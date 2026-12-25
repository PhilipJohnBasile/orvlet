import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import { decodeExtendedPreviewInWorker } from "../src/lib/extendedPreviewWorker.js";
import { createReviewDraftStore, reviewDraftKey } from "../src/git-action-menu/pullRequestReviewDraftStore.js";
import { pdfExternalHref } from "../src/components/ui/pdf-viewer.js";

test("extended previews use a worker, ignore stale replies and fall back without Worker", async (t) => {
  class FakeWorker {
    static instances: FakeWorker[] = [];
    request: { id: number } | undefined;
    terminated = false;
    listener: ((event: MessageEvent) => void) | undefined;
    constructor() { FakeWorker.instances.push(this); }
    postMessage(message: { id: number; cancel?: boolean }) { this.request = message; }
    addEventListener(type: string, listener: EventListenerOrEventListenerObject) {
      if (type === "message") this.listener = listener as (event: MessageEvent) => void;
    }
    removeEventListener(type: string) { if (type === "message") this.listener = undefined; }
    terminate() { this.terminated = true; }
    reply(result: unknown) { this.listener?.({ data: { id: this.request?.id, result } } as MessageEvent); }
  }
  const originalWorker = globalThis.Worker;
  Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: FakeWorker });
  t.after(() => Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: originalWorker }));
  const controller = new AbortController();
  const stale = decodeExtendedPreviewInWorker("rtf", new Uint8Array(), "old.rtf", controller.signal);
  const current = decodeExtendedPreviewInWorker("rtf", new Uint8Array(), "new.rtf");
  controller.abort();
  await assert.rejects(stale, { name: "AbortError" });
  FakeWorker.instances[0]!.reply({ text: "old" });
  FakeWorker.instances[1]!.reply({ text: "new" });
  assert.deepEqual(await current, { text: "new" });
  assert.equal(FakeWorker.instances[0]!.terminated, true);
  Object.defineProperty(globalThis, "Worker", { configurable: true, writable: true, value: undefined });
  const fallback = await decodeExtendedPreviewInWorker("rtf", new TextEncoder().encode("{\\rtf1 hello}"), "safe.rtf");
  assert.equal(typeof fallback, "object");
});

test("draft hydration tolerates corrupt and truncated JSON and submit clearing preserves newer edits", () => {
  const key = reviewDraftKey("/repo", undefined, 5);
  const values = new Map<string, string>();
  const storage = { getItem: (k: string) => values.get(k) ?? null, setItem: (k: string, v: string) => values.set(k, v), removeItem: (k: string) => values.delete(k) } as unknown as Storage;
  const store = createReviewDraftStore(() => storage);
  for (const malformed of ["{truncated", "null", "[]"]) {
    values.set(key, malformed);
    assert.doesNotThrow(() => store.hydrate(key));
  }
  store.update(key, { head: "a".repeat(40), body: "submitted" });
  const snapshot = store.state.getState()[key]!;
  store.update(key, { body: "new edit" });
  store.submitted(key, snapshot);
  assert.equal(store.state.getState()[key]?.body, "new edit");
});

test("PDF URL validation rejects unsafe schemes and accepts HTTPS and internal destinations", () => {
  for (const url of ["javascript:alert(1)", "data:text/html,x", "vbscript:msgbox(1)", "file:///etc/passwd"]) assert.equal(pdfExternalHref(url), null);
  assert.equal(pdfExternalHref("https://example.org/path"), "https://example.org/path");
});
