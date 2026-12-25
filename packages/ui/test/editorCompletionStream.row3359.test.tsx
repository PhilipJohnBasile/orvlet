// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run from packages/ui with: pnpm exec tsx --test test/editorCompletionStream.row3359.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, type TestContext } from "node:test";
import { setTimeout as sleep } from "node:timers/promises";
import { undo } from "@codemirror/commands";
import { EditorSelection } from "@codemirror/state";
import { EditorView } from "@codemirror/view";
import { ChannelClient, ChannelServer, ProxyChannel, createQueuePair } from "@orvlet/rpc";
import { IEditorCompletionService } from "@orvlet/services";
import { act, createElement, useState } from "react";
import { createRoot } from "react-dom/client";
import { createEditorCompletionService } from "../../services/src/editor-completions/editorCompletionService.js";
import { CodeEditorView, type CompletionStatus } from "../src/file-editor/CodeEditorView.js";
import { DEFAULT_FILE_EDITOR_SETTINGS } from "../src/lib/fileEditorSettings.js";

after(() => testDom.window.close());

Object.defineProperty(globalThis, "Window", { value: testDom.window.Window, configurable: true });
const range = testDom.window.Range.prototype as unknown as Record<string, unknown>;
range.getClientRects = () => [];
range.getBoundingClientRect = () => ({ left: 0, right: 0, top: 0, bottom: 0, width: 0, height: 0 });

const modelId = "orvlet/Wisp-2.1-1.5B-Pro-MLX";
const initialText = "const answer =";
const previewText = "nextValue";
const lateText = ".value;";
const settings = { ...DEFAULT_FILE_EDITOR_SETTINGS, aiCompletions: true, completionDelayMs: 100 };
const noop = () => undefined;

function sse(text: string, finish: "stop" | null = null): string {
  return `data: ${JSON.stringify({ choices: [{ index: 0, text, finish_reason: finish }] })}\n\n`;
}

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate() && Date.now() < deadline) await act(async () => sleep(10));
  assert.ok(predicate(), description);
}

function key(view: EditorView, name: "Tab" | "Escape"): boolean {
  const event = new testDom.window.KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true });
  view.contentDOM.dispatchEvent(event);
  return event.defaultPrevented;
}

async function mountStreamingEditor(t: TestContext, delayCancellation = false) {
  const workspacePath = await mkdtemp(join(tmpdir(), "orvlet-editor-stream-"));
  t.after(() => rm(workspacePath, { recursive: true, force: true }));
  const path = join(workspacePath, "main.txt");
  await writeFile(path, initialText);

  const requests: {
    path: string | undefined;
    authorization: string | undefined;
    body: Record<string, unknown>;
    response: ServerResponse;
  }[] = [];
  const server = createServer((request, response) => {
    let raw = "";
    request.setEncoding("utf8");
    request.on("data", (chunk: string) => { raw += chunk; });
    request.on("end", () => {
      requests.push({ path: request.url, authorization: request.headers.authorization, body: JSON.parse(raw), response });
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.write(sse(previewText));
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  t.after(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`;
  const host = createEditorCompletionService({
    currentModel: async () => ({ providerId: "fixture-provider", modelId }),
    describeProvider: () => ({
      providerId: "fixture-provider", name: "Fixture", apiType: "openai-chat-completions",
      baseUrl, local: true, keyless: true, privacyFilter: false, engine: true,
    }),
    engineEndpoint: async () => ({ baseUrl, token: "editor-stream-test" }),
    generateText: async () => { throw new Error("Expected structured FIM"); },
  });
  const [clientProtocol, serverProtocol] = createQueuePair();
  const channelServer = new ChannelServer(serverProtocol, "editor-stream-host");
  const channelClient = new ChannelClient(clientProtocol);
  const completionIds: string[] = [];
  const cancelledIds: string[] = [];
  const settled: Awaited<ReturnType<IEditorCompletionService["complete"]>>[] = [];
  const cancellationGate = Promise.withResolvers<void>();
  channelServer.registerChannel(IEditorCompletionService.channelName, ProxyChannel.fromService({
    ...host,
    async complete(request: Parameters<IEditorCompletionService["complete"]>[0]) {
      completionIds.push(request.requestId);
      const result = await host.complete(request);
      settled.push(result);
      return result;
    },
    async cancel(request: Parameters<IEditorCompletionService["cancel"]>[0]) {
      cancelledIds.push(request.requestId);
      if (delayCancellation) await cancellationGate.promise;
      return host.cancel(request);
    },
  }));
  const service = ProxyChannel.toService<IEditorCompletionService>(channelClient.getChannel(IEditorCompletionService.channelName));

  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  t.after(async () => {
    try {
      await act(async () => root.unmount());
    } finally {
      cancellationGate.resolve();
      channelClient.dispose();
      channelServer.dispose();
      container.remove();
    }
  });
  const statuses: CompletionStatus[] = [];
  const documentChanges: string[] = [];
  function Harness() {
    const [doc, setDoc] = useState(initialText);
    return createElement(CodeEditorView, {
      handleRef: null, fileName: "main.txt", workspacePath, path, text: doc, baseText: initialText,
      baseVersion: "cpu-fixture", indentUnit: "  ", fontSizePx: 14, dark: false, settings, gitService: null,
      blameLabels: { notCommitted: "Not committed" },
      vim: { save: async () => true, isDirty: () => false, close: noop, discard: noop },
      onChange: (text) => { documentChanges.push(text); setDoc(text); },
      onFocus: noop, onSelectionChange: noop, onComposingChange: noop, onStatus: noop, onVimModeChange: noop,
      completionService: service,
      onCompletionStatus: (status) => statuses.push(status),
    });
  }
  await act(async () => root.render(createElement(Harness)));
  await waitFor(() => statuses.some((status) => status.kind === "ready"), "the mounted editor attaches streaming completions over RPC");
  const content = container.querySelector<HTMLElement>(".cm-content");
  assert.ok(content);
  const view = EditorView.findFromDOM(content);
  assert.ok(view);
  await act(async () => view.dispatch({
    changes: { from: initialText.length, insert: " " },
    selection: EditorSelection.cursor(initialText.length + 1),
    userEvent: "input.type",
  }));
  const ghost = () => container.querySelector(".cm-ghost-text")?.textContent;
  await waitFor(() => ghost() === previewText, "the first completion bytes render while the response is open");
  assert.equal(requests.length, 1);
  const [request] = requests;
  assert.ok(request);
  assert.equal(request.path, "/v1/fim/completions");
  assert.equal(request.authorization, "Bearer editor-stream-test");
  assert.equal(request.body.stream, true);
  assert.equal(request.body.prefix, `${initialText} `);
  assert.equal(request.response.writableEnded, false);
  assert.equal(settled.length, 0, "the Host has not received the final result");
  assert.equal(view.state.doc.toString(), `${initialText} `, "the preview has not edited the file");

  return {
    view, service, workspacePath, ghost, statuses, documentChanges, completionIds, cancelledIds, settled,
    response: request.response,
  };
}

test("a mounted editor accepts the streamed snapshot with Tab, aborts HTTP, and undoes it once", async (t) => {
  const fixture = await mountStreamingEditor(t);
  const { view, response, ghost, documentChanges, completionIds, cancelledIds, settled, statuses } = fixture;
  await act(async () => { assert.equal(key(view, "Tab"), true); });
  assert.equal(view.state.doc.toString(), `${initialText} ${previewText}`);
  assert.equal(ghost(), undefined);
  await waitFor(() => response.destroyed && settled.length === 1, "Tab aborts the held-open HTTP response");
  assert.deepEqual(cancelledIds, completionIds);
  assert.deepEqual(settled, [{ status: "cancelled" }]);
  assert.deepEqual(documentChanges, [`${initialText} `, `${initialText} ${previewText}`]);
  assert.ok(!statuses.some((status) => status.latencyMs !== undefined));
  await act(async () => { assert.equal(undo(view), true); });
  assert.equal(view.state.doc.toString(), `${initialText} `);
});

test("the mounted editor updates its preview and reports latency when the stream finishes", async (t) => {
  const { view, response, ghost, statuses, cancelledIds } = await mountStreamingEditor(t);
  response.write(sse(lateText));
  await waitFor(() => ghost() === previewText + lateText, "the next HTTP delta updates the RPC preview");
  assert.ok(!statuses.some((status) => status.latencyMs !== undefined));
  response.end(`${sse("", "stop")}data: [DONE]\n\n`);
  await waitFor(() => statuses.some((status) => status.latencyMs !== undefined), "the editor reports the completed request");
  await act(async () => { assert.equal(key(view, "Tab"), true); });
  assert.equal(view.state.doc.toString(), `${initialText} ${previewText}${lateText}`);
  assert.deepEqual(cancelledIds, []);
});

const invalidations: { label: string; apply(view: EditorView): void; expected: string }[] = [
  { label: "Tab acceptance", apply: (view) => { assert.equal(key(view, "Tab"), true); }, expected: `${initialText} ${previewText}` },
  { label: "Escape", apply: (view) => { assert.equal(key(view, "Escape"), true); }, expected: `${initialText} ` },
  { label: "cursor movement", apply: (view) => view.dispatch({ selection: EditorSelection.cursor(0) }), expected: `${initialText} ` },
  { label: "editing", apply: (view) => view.dispatch({ changes: { from: 0, insert: "// edited\n" }, userEvent: "input.paste" }), expected: `// edited\n${initialText} ` },
];

for (const { label, apply, expected } of invalidations) {
  test(`a mounted editor ignores late preview and final RPC delivery after ${label}`, async (t) => {
    const { view, response, ghost, service, workspacePath, completionIds, cancelledIds, settled, statuses } = await mountStreamingEditor(t, true);
    const requestId = completionIds[0]!;
    const latePreviews: string[] = [];
    const observer = service.onDynamicCompletionPreview!(requestId)((text) => latePreviews.push(text));
    t.after(() => observer.dispose());
    await act(async () => apply(view));
    await waitFor(() => cancelledIds.length === 1, "the editor sends the scoped cancellation to the Host");
    assert.deepEqual(cancelledIds, [requestId]);
    assert.equal(ghost(), undefined);

    // Cancellation is paused at the server boundary to reproduce a completion already in flight.
    response.end(`${sse(lateText)}${sse("", "stop")}data: [DONE]\n\n`);
    await waitFor(() => latePreviews.includes(previewText + lateText) && settled.length === 1, "late preview crosses RPC and the Host finishes");
    await service.describe({ workspacePath, fimFormat: "auto" });
    assert.equal(settled[0]?.status, "ok");
    assert.equal(ghost(), undefined, "neither late result republishes ghost text");
    assert.equal(view.state.doc.toString(), expected);
    assert.ok(!statuses.some((status) => status.latencyMs !== undefined));
  });
}
