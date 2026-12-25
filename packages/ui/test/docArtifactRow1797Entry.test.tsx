// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/docArtifactRow1797Entry.test.tsx
// specs/doc-artifact.md, row 1797 entry point: a .orvdoc.json opened through the artifact route is a
// tab that renders the real view, shows agent comments and sends an @agent comment to the task.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { createHash } from "node:crypto";
import { serializeDoc, type DocArtifact } from "../src/doc-artifact/docArtifactModel.js";
import { docArtifactTargetForSource } from "../src/doc-artifact/docArtifactEntry.js";

const path = "/workspace/launch.orvdoc.json";
const seed: DocArtifact = {
  version: 1,
  id: "d1",
  title: "Launch plan",
  tabs: [
    { id: "t1", title: "Overview", html: "<p>Long overview text here.</p>" },
    { id: "t2", title: "Budget", html: "<p>Budget</p>" },
  ],
  comments: [{ id: "a1", tabId: "t1", author: "agent", body: "I chose a short intro because you asked for brevity." }],
};
const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const version = (text: string) => ({ sha256: sha(text), size: text.length, mtimeMs: 0 });
const store = { content: serializeDoc(seed), writes: 0 };
const sent: string[] = [];
const watchListeners = new Map<string, (event: { changedPath?: string }) => void>();
let watchCount = 0;

const fileService = {
  readWorkspaceTextFile: async () => ({ status: "ok" as const, path, content: store.content, version: version(store.content) }),
  writeWorkspaceTextFile: async (request: { content: string; expectedSha256: string }) => {
    if (request.expectedSha256 !== sha(store.content)) {
      return { status: "conflict" as const, current: { version: version(store.content), content: store.content } };
    }
    store.content = request.content;
    store.writes += 1;
    return { status: "saved" as const, version: version(store.content) };
  },
  stat: async () => ({ size: store.content.length, mtimeMs: 0 }),
};

const fileWatcherService = {
  watch: async () => ({ id: `watch-${++watchCount}` }),
  unwatch: async () => {},
  onDynamicChange: (id: string) => (listener: (event: { changedPath?: string }) => void) => {
    watchListeners.set(id, listener);
    return { dispose: () => watchListeners.delete(id) };
  },
};

const fakeServices = { fileService, fileWatcherService, orvletAgentService: {} };
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: {
    useWorkspaceServicesResolution: () => ({ services: fakeServices, remoteSessionId: null }),
    useWorkspaceServices: () => fakeServices,
    useBaseWorkspaceServices: () => fakeServices,
    useOptionalBaseWorkspaceServices: () => fakeServices,
  },
});
mock.module(new URL("../src/lib/diffCommentSteer.ts", import.meta.url), {
  namedExports: {
    buildDiffCommentsMessage: () => "comment",
    createReviewChat: async () => ({ ok: false as const, reason: "not used" }),
    sendDiffCommentToTask: async () => true,
    sendSteerTextToTask: async () => true,
    sendSteerTextToTaskWithReason: async (input: { text: string }) => {
      sent.push(input.text);
      const doc = JSON.parse(store.content) as DocArtifact;
      const commentId = /Comment id: (\S+)/u.exec(input.text)![1]!;
      store.content = serializeDoc({
        ...doc,
        tabs: doc.tabs.map((tab) => (tab.id === "t1" ? { ...tab, html: "<p>Short.</p>" } : tab)),
        comments: [...doc.comments, { id: "r1", tabId: "t1", author: "agent", parentId: commentId, body: "Shortened to one sentence." }],
      });
      return { ok: true as const };
    },
  },
});

const { ArtifactSidePane } = await import("../src/artifacts/ArtifactSidePane.js");
const { openArtifactSidePane } = await import("../src/artifacts/openArtifactSidePane.js");

const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement;
const type = (el: Element, value: string) => {
  const proto = testDom.window.HTMLTextAreaElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(el, value);
  el.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};

test("a doc file opened through the file route becomes a side-pane tab keyed by workspace and path", () => {
  const target = docArtifactTargetForSource({ type: "file", title: "launch.orvdoc.json", path });
  assert.deepEqual(target, { kind: "doc", path, title: "launch.orvdoc.json" });
  assert.equal(docArtifactTargetForSource({ type: "file", title: "notes.md", path: "/workspace/notes.md" }), null);
  assert.equal(docArtifactTargetForSource({ type: "image", title: "shot.png", path: "/workspace/shot.png", mediaType: "image/png" }), null);
  const request = { taskId: "task-1", workspacePath: "/workspace", target: target! };
  const opened = openArtifactSidePane(null, request);
  assert.equal(opened.tabs.length, 1);
  const tab = opened.tabs[0]!;
  assert.equal(tab.type, "artifact");
  assert.equal(tab.target.kind, "doc");
  assert.match(tab.id, /doc/u);
  const again = openArtifactSidePane(opened, request);
  assert.equal(again.tabs.length, 1, "opening the same file focuses its existing tab");
  assert.equal(again.activeTabId, tab.id);
});

test("the opened tab renders tabs and agent comments; an @agent comment sends, then the reply and edit show", async () => {
  const request = {
    taskId: "task-1",
    workspacePath: "/workspace",
    target: { kind: "doc" as const, path, title: "launch.orvdoc.json" },
  };
  const tab = openArtifactSidePane(null, request).tabs[0]!;
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => { root.render(<ArtifactSidePane tab={tab} isVisible />); });
  await pause();
  assert.ok(q("doc-artifact-pane"), "the doc pane is the rendered tab body");
  assert.equal(q("doc-editor").innerHTML, "<p>Long overview text here.</p>");
  assert.match(document.body.textContent ?? "", /I chose a short intro/u);
  assert.equal(document.querySelectorAll('[role="tab"]').length, 2);

  await act(async () => { type(q("doc-comment-body"), "@agent shorten this"); });
  assert.equal((q("doc-send-to-agent") as HTMLInputElement).checked, true);
  await act(async () => { q("doc-comment-save").click(); });
  await pause();
  assert.equal(sent.length, 1);
  assert.match(sent[0]!, /launch\.orvdoc\.json/u);
  assert.match(sent[0]!, /parentId/u);

  // The agent's Write lands while the pane is open: the file watcher reloads it with no focus change.
  for (const listener of [...watchListeners.values()]) listener({ changedPath: path });
  await pause();
  assert.equal(q("doc-editor").innerHTML, "<p>Short.</p>");
  assert.match(document.body.textContent ?? "", /Shortened to one sentence\./u);
  assert.match(document.body.textContent ?? "", /sent to agent/u);
  assert.ok(store.writes >= 1, "the comment was saved through the file service");

  await act(async () => { window.dispatchEvent(new testDom.window.Event("focus")); });
  await pause();
  assert.equal(q("doc-editor").innerHTML, "<p>Short.</p>");
  await act(async () => { root.unmount(); });
});
