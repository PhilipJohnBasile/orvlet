// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Mounted production hook; clipboard/editor ports are synthetic, with no OS clipboard or terminal.
import assert from "node:assert/strict";
import { test } from "node:test";
import { JSDOM } from "jsdom";
import React, { act } from "react";
import { useClipboardTextPaste } from "../src/app-clipboard-text.js";
import type { PromptInputEditor } from "../src/app-input-pane.js";

type Input = Parameters<typeof useClipboardTextPaste>[0];
function deferred() {
  let resolve!: (text: string | null) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<string | null>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
function reader() {
  const reads: ReturnType<typeof deferred>[] = [];
  const read = () => { const next = deferred(); reads.push(next); return next.promise; };
  return { read, reads };
}
function editor(initial = "draft", cursor = initial.length) {
  const inserted: string[] = [];
  let text = initial, focused = false, focusCalls = 0;
  // The port implements the operations the hook uses; insertion semantics belong to the editor.
  const port = {
    get plainText() { return text; },
    get cursorOffset() { return cursor; },
    get focused() { return focused; },
    insertText(value: string) {
      inserted.push(value);
      text = text.slice(0, cursor) + value + text.slice(cursor);
      cursor += value.length;
    },
    focus() { focused = true; focusCalls += 1; },
  } as PromptInputEditor;
  return { port, inserted, get focusCalls() { return focusCalls; } };
}
async function mounted(readClipboardText: Input["readClipboardText"], initial: PromptInputEditor | null) {
  const dom = new JSDOM("<!doctype html><div id='root'></div>");
  const names = ["window", "document", "navigator", "IS_REACT_ACT_ENVIRONMENT"];
  const previous = new Map(names.map(name => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const name of names) Object.defineProperty(globalThis, name, {
    configurable: true,
    value: name === "IS_REACT_ACT_ENVIRONMENT" ? true : dom.window[name as keyof typeof dom.window],
  });
  const { createRoot } = await import("react-dom/client");
  const root = createRoot(document.getElementById("root")!);
  const drafts: string[] = [], statuses: string[] = [];
  let paste!: () => void, disposed = false;
  let input: Input = { readClipboardText, editorRef: { current: initial },
    setDraftValue: value => drafts.push(value), setStatus: value => statuses.push(value) };
  function Probe() { paste = useClipboardTextPaste(input); return null; }
  async function render(next: Partial<Input> = {}) {
    input = { ...input, ...next };
    await act(async () => root.render(React.createElement(Probe)));
  }
  async function unmount() {
    if (!disposed) { disposed = true; await act(async () => root.unmount()); }
  }
  await render();
  return {
    drafts, statuses,
    get paste() { return paste; },
    get ref() { return input.editorRef; },
    render, unmount,
    async close() {
      await unmount();
      dom.window.close();
      for (const name of names) {
        const descriptor = previous.get(name);
        if (descriptor) Object.defineProperty(globalThis, name, descriptor);
        else Reflect.deleteProperty(globalThis, name);
      }
    },
  };
}
const click = (mount: { paste(): void }) => act(async () => mount.paste());
const resolve = (read: ReturnType<typeof deferred>, text: string | null) => act(async () => {
  read.resolve(text); await Promise.resolve();
});
const reject = (read: ReturnType<typeof deferred>) => act(async () => {
  read.reject(new Error("synthetic failure")); await Promise.resolve();
});

test("current owner inserts at cursor, projects plain text, focuses and admits one pending read", async () => {
  const q = reader(), a = editor("left-right", 5), h = await mounted(q.read, a.port);
  try {
    await click(h); await click(h);
    assert.equal(q.reads.length, 1);
    await resolve(q.reads[0]!, "🦋\nplain");
    assert.equal(a.port.plainText, "left-🦋\nplainright");
    assert.deepEqual(h.drafts, [a.port.plainText]);
    assert.equal(a.focusCalls, 1);
    assert.deepEqual(h.statuses, ["Pasted 7 characters."]);
    await click(h);
    assert.equal(q.reads.length, 2, "settlement releases this owner's next read");
    await resolve(q.reads[1]!, "");
  } finally { await h.close(); }
});
test("current empty and failed reads keep their statuses and release pending admission", async () => {
  const q = reader(), a = editor(), h = await mounted(q.read, a.port);
  try {
    await click(h); await resolve(q.reads[0]!, null);
    await click(h); await reject(q.reads[1]!);
    assert.deepEqual(h.statuses, ["The clipboard has no text.", "Could not paste: synthetic failure"]);
    assert.deepEqual(a.inserted, []);
    assert.deepEqual(h.drafts, []);
    assert.equal(a.focusCalls, 0);
  } finally { await h.close(); }
});
test("current unavailable reader keeps its status", async () => {
  const a = editor(), h = await mounted(undefined, a.port);
  try {
    await click(h);
    assert.deepEqual(h.statuses, ["Pasting from the clipboard is not available here."]);
    assert.deepEqual(a.inserted, []);
  } finally { await h.close(); }
});
test("deferred editor A text cannot enter replacement B or change current status", async () => {
  const q = reader(), a = editor("A"), b = editor("B"), h = await mounted(q.read, a.port);
  try {
    await click(h); h.ref.current = b.port; await h.render();
    await resolve(q.reads[0]!, "obsolete");
    assert.deepEqual(b.inserted, [], "text was admitted to A, never to replacement B");
    assert.deepEqual(a.inserted, []);
    assert.deepEqual(h.drafts, []); assert.deepEqual(h.statuses, []);
    assert.equal(b.focusCalls, 0);
  } finally { await h.close(); }
});
test("replacement B can read while A is pending and A's finally cannot release B", async () => {
  const q = reader(), a = editor("A"), b = editor("B"), h = await mounted(q.read, a.port);
  try {
    await click(h); h.ref.current = b.port;
    await click(h);
    assert.equal(q.reads.length, 2, "a new owner is not blocked by the obsolete read");
    await resolve(q.reads[0]!, "obsolete");
    await click(h);
    assert.equal(q.reads.length, 2, "obsolete cleanup cannot release the current pending read");
    await resolve(q.reads[1]!, "fresh");
    assert.deepEqual(a.inserted, []); assert.deepEqual(b.inserted, ["fresh"]);
    assert.deepEqual(h.drafts, ["Bfresh"]); assert.deepEqual(h.statuses, ["Pasted 5 characters."]);
  } finally { await h.close(); }
});
test("reader replacement starts fresh admission and discards the old successful read", async () => {
  const old = reader(), current = reader(), a = editor(), h = await mounted(old.read, a.port);
  try {
    await click(h); await h.render({ readClipboardText: current.read }); await click(h);
    assert.equal(current.reads.length, 1);
    await resolve(old.reads[0]!, "obsolete"); await click(h);
    assert.equal(current.reads.length, 1);
    await resolve(current.reads[0]!, "fresh");
    assert.deepEqual(a.inserted, ["fresh"]);
    assert.deepEqual(h.statuses, ["Pasted 5 characters."]);
  } finally { await h.close(); }
});
test("reader replacement excludes stale failures from current status", async () => {
  const old = reader(), current = reader(), a = editor(), h = await mounted(old.read, a.port);
  try {
    await click(h); await h.render({ readClipboardText: current.read });
    await reject(old.reads[0]!);
    assert.deepEqual(h.statuses, []); assert.deepEqual(h.drafts, []);
  } finally { await h.close(); }
});
test("editor replacement excludes stale empty-clipboard status", async () => {
  const q = reader(), a = editor(), b = editor(), h = await mounted(q.read, a.port);
  try {
    await click(h); h.ref.current = b.port; await h.render();
    await resolve(q.reads[0]!, null);
    assert.deepEqual(h.statuses, []); assert.deepEqual(b.inserted, []);
  } finally { await h.close(); }
});
test("replacement ref invalidates admission even when it holds the same editor", async () => {
  const q = reader(), a = editor(), h = await mounted(q.read, a.port);
  try {
    await click(h); await h.render({ editorRef: { current: a.port } });
    await resolve(q.reads[0]!, "obsolete");
    assert.deepEqual(a.inserted, []); assert.deepEqual(h.statuses, []);
  } finally { await h.close(); }
});
test("unmount drops late success and retained callback invocation", async () => {
  const q = reader(), a = editor(), h = await mounted(q.read, a.port);
  try {
    await click(h); const retained = h.paste; await h.unmount();
    await resolve(q.reads[0]!, "obsolete");
    assert.deepEqual(a.inserted, []); assert.deepEqual(h.drafts, []); assert.deepEqual(h.statuses, []);
    await act(async () => retained());
    assert.equal(q.reads.length, 1); assert.equal(a.focusCalls, 0);
  } finally { await h.close(); }
});
test("unmount drops late failure", async () => {
  const q = reader(), a = editor(), h = await mounted(q.read, a.port);
  try {
    await click(h); await h.unmount(); await reject(q.reads[0]!);
    assert.deepEqual(h.statuses, []);
  } finally { await h.close(); }
});
test("disabling the reader discards its old reply and preserves current unavailable status", async () => {
  const q = reader(), a = editor(), h = await mounted(q.read, a.port);
  try {
    await click(h); await h.render({ readClipboardText: undefined });
    await resolve(q.reads[0]!, "obsolete"); await click(h);
    assert.deepEqual(a.inserted, []);
    assert.deepEqual(h.statuses, ["Pasting from the clipboard is not available here."]);
  } finally { await h.close(); }
});
test("committed A to B to A replacement does not revive A's old request", async () => {
  const q = reader(), a = editor(), b = editor(), h = await mounted(q.read, a.port);
  try {
    await click(h); h.ref.current = b.port; await h.render();
    h.ref.current = a.port; await h.render(); await resolve(q.reads[0]!, "obsolete");
    assert.deepEqual(a.inserted, []); assert.deepEqual(h.statuses, []);
  } finally { await h.close(); }
});
test("ordinary callback refresh preserves pending read and projects to current callbacks", async () => {
  const q = reader(), a = editor(), h = await mounted(q.read, a.port);
  const drafts: string[] = [], statuses: string[] = [];
  try {
    await click(h);
    await h.render({ setDraftValue: value => drafts.push(value), setStatus: value => statuses.push(value) });
    await click(h); assert.equal(q.reads.length, 1);
    await resolve(q.reads[0]!, "fresh");
    assert.deepEqual(h.drafts, []); assert.deepEqual(h.statuses, []);
    assert.deepEqual(drafts, ["draftfresh"]); assert.deepEqual(statuses, ["Pasted 5 characters."]);
  } finally { await h.close(); }
});
test("no live editor admits no clipboard read", async () => {
  const q = reader(), h = await mounted(q.read, null);
  try {
    await click(h); assert.equal(q.reads.length, 0); assert.deepEqual(h.statuses, []);
  } finally { await h.close(); }
});
