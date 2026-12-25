// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/docArtifactRow1797.test.tsx
// specs/doc-artifact.md, row 1797: tabs, autosave, comments and Send to agent with a scripted agent.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createHash } from "node:crypto";
import { DocArtifactView } from "../src/doc-artifact/DocArtifactView.js";
import { DocController, type SendToAgent } from "../src/doc-artifact/docArtifactController.js";
import { parseDoc, sanitizeDocHtml, serializeDoc, buildDocDraftPrompt, type DocArtifact } from "../src/doc-artifact/docArtifactModel.js";
import type { DocFilePort, Scheduler } from "../src/doc-artifact/docArtifactPersistence.js";

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const version = (text: string) => ({ sha256: sha(text), size: text.length, mtimeMs: 0 });

/** An in-memory file with the real hash precondition, plus a manual scheduler. */
function fixture(initial: DocArtifact) {
  let content = serializeDoc(initial);
  const writes: string[] = [];
  const file: DocFilePort = {
    read: async () => ({ status: "ok", path: "a.orvdoc.json", content, version: version(content) }),
    write: async (next, expected) => {
      if (expected !== sha(content)) return { status: "conflict", current: { version: version(content), content } };
      content = next;
      writes.push(next);
      return { status: "saved", version: version(content) };
    },
  };
  let pending: (() => void) | null = null;
  const scheduler: Scheduler = { set: (fn) => ((pending = fn), 1), clear: () => { pending = null; } };
  return {
    file, scheduler, writes,
    read: () => parseDoc(content)!,
    agentWrites: (doc: DocArtifact) => { content = serializeDoc(doc); },
    fire: () => { const fn = pending; pending = null; fn?.(); },
    hasTimer: () => pending !== null,
  };
}

const seed: DocArtifact = {
  version: 1, id: "d1", title: "Plan",
  tabs: [{ id: "t1", title: "Overview", html: "<p>Long overview text here.</p>" }, { id: "t2", title: "Budget", html: "<p>Budget</p>" }],
  comments: [{ id: "a1", tabId: "t1", author: "agent", body: "I chose a short intro because you asked for brevity." }],
};
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
const type = (el: Element, value: string) => {
  const proto = el instanceof testDom.window.HTMLTextAreaElement ? testDom.window.HTMLTextAreaElement.prototype : testDom.window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement;

async function mount(fx: ReturnType<typeof fixture>, sendToAgent: SendToAgent) {
  const controller = new DocController({ path: "a.orvdoc.json", file: fx.file, sendToAgent, scheduler: fx.scheduler });
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => { root.render(<DocArtifactView controller={controller} />); });
  await act(async () => { await controller.load(); });
  return { controller, root };
}

test("tabs show the agent's draft and agent comments; switching tabs flushes autosave", async () => {
  const fx = fixture(seed);
  const { root } = await mount(fx, async () => ({ ok: true }));
  assert.match(document.body.textContent ?? "", /I chose a short intro/);
  assert.equal(q("doc-editor").innerHTML, "<p>Long overview text here.</p>");
  await act(async () => { q("doc-tab-t2").click(); });
  assert.equal(q("doc-editor").innerHTML, "<p>Budget</p>");
  assert.doesNotMatch(document.body.textContent ?? "", /I chose a short intro/);
  await act(async () => { q("doc-new-tab").click(); });
  assert.equal(document.querySelectorAll('[role="tab"]').length, 3);
  await act(async () => { root.unmount(); });
});

test("typing autosaves after the quiet period and a tab switch saves at once", async () => {
  const fx = fixture(seed);
  const { controller, root } = await mount(fx, async () => ({ ok: true }));
  const editor = q("doc-editor");
  editor.innerHTML = "<p>New text</p><script>alert(1)</script>";
  await act(async () => { editor.dispatchEvent(new testDom.window.Event("input", { bubbles: true })); });
  assert.equal(q("doc-save-state").textContent, "Unsaved changes");
  assert.equal(fx.writes.length, 0);
  assert.ok(fx.hasTimer());
  await act(async () => { fx.fire(); await controller.flush(); });
  assert.equal(fx.read().tabs[0]!.html, "<p>New text</p>");
  assert.equal(q("doc-save-state").textContent, "Saved");
  editor.innerHTML = "<p>Again</p>";
  await act(async () => { editor.dispatchEvent(new testDom.window.Event("input", { bubbles: true })); });
  await act(async () => { q("doc-tab-t2").click(); await controller.flush(); });
  assert.equal(fx.read().tabs[0]!.html, "<p>Again</p>");
  await act(async () => { root.unmount(); });
});

test("a comment with @agent and Send to agent checked sends one message; the scripted agent replies and edits", async () => {
  const fx = fixture(seed);
  const sent: string[] = [];
  const agent: SendToAgent = async (text) => {
    sent.push(text);
    const doc = fx.read();
    const id = /Comment id: (\S+)/.exec(text)![1]!;
    fx.agentWrites({
      ...doc,
      tabs: doc.tabs.map((t) => (t.id === "t1" ? { ...t, html: "<p>Short.</p>" } : t)),
      comments: [...doc.comments, { id: "r1", tabId: "t1", author: "agent", parentId: id, body: "Shortened to one sentence." }],
    });
    return { ok: true };
  };
  const { controller, root } = await mount(fx, agent);
  const body = q("doc-comment-body");
  await act(async () => { type(body, "@agent shorten this"); });
  const box = q("doc-send-to-agent") as HTMLInputElement;
  assert.equal(box.checked, true);
  await act(async () => { q("doc-comment-save").click(); await controller.flush(); });
  await flush();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /a\.orvdoc\.json/);
  assert.match(sent[0]!, /parentId/);
  assert.match(sent[0]!, /Long overview text here\./);
  await act(async () => { await controller.load(); });
  assert.equal(q("doc-editor").innerHTML, "<p>Short.</p>");
  assert.match(document.body.textContent ?? "", /Shortened to one sentence\./);
  assert.match(document.body.textContent ?? "", /sent to agent/);
  await act(async () => { root.unmount(); });
});

test("unchecked Send to agent and comments without a mention send nothing", async () => {
  const fx = fixture(seed);
  const sent: string[] = [];
  const { controller, root } = await mount(fx, async (t) => (sent.push(t), { ok: true }));
  await act(async () => { type(q("doc-comment-body"), "@agent please check"); });
  await act(async () => { q("doc-send-to-agent").click(); });
  assert.equal((q("doc-send-to-agent") as HTMLInputElement).checked, false);
  await act(async () => { q("doc-comment-save").click(); await controller.flush(); });
  await act(async () => { type(q("doc-comment-body"), "just a note"); });
  assert.equal((q("doc-send-to-agent") as HTMLInputElement).disabled, true);
  await act(async () => { q("doc-comment-save").click(); await controller.flush(); });
  assert.equal(sent.length, 0);
  assert.equal(fx.read().comments.filter((c) => c.author === "user").length, 2);
  await act(async () => { root.unmount(); });
});

test("a rejected send keeps the comment and shows the reason", async () => {
  const fx = fixture(seed);
  const { controller, root } = await mount(fx, async () => ({ ok: false, reason: "The task is not running." }));
  await act(async () => { type(q("doc-comment-body"), "@agent rewrite"); });
  await act(async () => { q("doc-comment-save").click(); await controller.flush(); });
  await flush();
  await act(async () => { await controller.flush(); });
  assert.match(q("doc-message").textContent ?? "", /The task is not running\./);
  assert.match(document.body.textContent ?? "", /send failed/);
  assert.equal(fx.read().comments.some((c) => c.body === "@agent rewrite" && c.sendState === "failed"), true);
  await act(async () => { root.unmount(); });
});

test("an agent write between the user's edit and its save merges without losing either edit", async () => {
  const fx = fixture(seed);
  const { controller, root } = await mount(fx, async () => ({ ok: true }));
  const editor = q("doc-editor");
  editor.innerHTML = "<p>User overview</p>";
  await act(async () => { editor.dispatchEvent(new testDom.window.Event("input", { bubbles: true })); });
  const disk = fx.read();
  fx.agentWrites({ ...disk, tabs: disk.tabs.map((t) => (t.id === "t2" ? { ...t, html: "<p>Agent budget</p>" } : t)) });
  await act(async () => { await controller.flush(); });
  const merged = fx.read();
  assert.equal(merged.tabs[0]!.html, "<p>User overview</p>");
  assert.equal(merged.tabs[1]!.html, "<p>Agent budget</p>");
  assert.match(q("doc-message").textContent ?? "", /merged/);
  await act(async () => { root.unmount(); });
});

test("Cmd+/ lists the shortcuts; sanitizer and draft prompt", async () => {
  const fx = fixture(seed);
  const { root } = await mount(fx, async () => ({ ok: true }));
  await act(async () => {
    document.querySelector("section")!.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "/", metaKey: true, bubbles: true }));
  });
  assert.match(q("doc-shortcuts").textContent ?? "", /Bold/);
  assert.equal(sanitizeDocHtml('<p onclick="x()">a</p><a href="javascript:x">b</a><img src=x><a href="https://e.com">c</a>'), '<p>a</p><a>b</a><a href="https://e.com">c</a>');
  assert.match(buildDocDraftPrompt({ path: "x.orvdoc.json", topic: "launch" }), /at most 4 short clarifying questions/);
  await act(async () => { root.unmount(); });
});
