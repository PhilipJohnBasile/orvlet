// The file editor's production completion caller: the Local Host and CodeMirror are wired through
// CodeEditorView, and a remote request stays idle until its exact provider receives consent.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { act, createElement, useCallback, useState } from "react";
import { JSDOM } from "jsdom";
import type { ConfirmDialogRequest } from "../src/store/confirmDialogStore.js";
import type { CompletionStatus } from "../src/file-editor/useGhostTextAttachment.js";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
  url: "http://localhost",
  pretendToBeVisual: true,
});
const globals = [
  "window",
  "Window",
  "document",
  "navigator",
  "customElements",
  "Node",
  "Text",
  "HTMLElement",
  "HTMLInputElement",
  "HTMLTextAreaElement",
  "HTMLButtonElement",
  "DocumentFragment",
  "NodeFilter",
  "Element",
  "MutationObserver",
  "FocusEvent",
  "getSelection",
  "requestAnimationFrame",
  "cancelAnimationFrame",
  "getComputedStyle",
  "KeyboardEvent",
  "MouseEvent",
  "PointerEvent",
  "Event",
  "CustomEvent",
  "Range",
  "DOMRect",
];
for (const name of globals) {
  const value = (dom.window as unknown as Record<string, unknown>)[name];
  Object.defineProperty(globalThis, name, {
    configurable: true,
    writable: true,
    value:
      name === "requestAnimationFrame" ||
      name === "cancelAnimationFrame" ||
      name === "getComputedStyle"
        ? (value as (...args: unknown[]) => unknown).bind(dom.window)
        : value,
  });
}
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", {
  configurable: true,
  writable: true,
  value: true,
});
const rangePrototype = dom.window.Range.prototype as unknown as Record<string, unknown>;
rangePrototype.getClientRects = () => [];
rangePrototype.getBoundingClientRect = () => ({
  left: 0,
  right: 0,
  top: 0,
  bottom: 0,
  width: 0,
  height: 0,
});
dom.window.HTMLCanvasElement.prototype.getContext = () => null;

const { createRoot } = await import("react-dom/client");
const { EditorSelection } = await import("@codemirror/state");
const { EditorView } = await import("@codemirror/view");
const { getFileEditorDraftKey, useFileEditorDraftStore } = await import("../src/lib/fileEditor.js");
const { CodeEditorView } = await import("../src/file-editor/CodeEditorView.js");
const { CompletionStatusChip } = await import("../src/file-editor/LanguageServerStatusChip.js");
const { confirmInlineCompletionConsent } =
  await import("../src/file-editor/inlineCompletionConsent.js");
const { AiCompletionSettingsRows } = await import("../src/settings/AiCompletionSettingsRows.js");
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
const { createEditorCompletionService } =
  await import("../../services/src/editor-completions/editorCompletionService.js");
const { DEFAULT_FILE_EDITOR_SETTINGS, useFileEditorSettings } =
  await import("../src/lib/fileEditorSettings.js");

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate: () => boolean, description: string): Promise<void> {
  const deadline = Date.now() + 3_000;
  while (!predicate() && Date.now() < deadline) await act(async () => sleep(10));
  assert.ok(predicate(), description);
}

function type(view: InstanceType<typeof EditorView>, text: string): void {
  const head = view.state.selection.main.head;
  view.dispatch({
    changes: { from: head, insert: text },
    selection: EditorSelection.cursor(head + text.length),
    userEvent: "input.type",
  });
}

test("a provider change while completions are enabled needs cursor-only consent before the model receives code", async () => {
  const workspacePath = mkdtempSync(join(tmpdir(), "orvlet-inline-consent-"));
  const path = join(workspacePath, "main.txt");
  writeFileSync(path, "const answer = ");
  const providerId = "remote-provider";
  let selection = { providerId: "local-provider", modelId: "qwen2.5-coder" };
  const description: ConfirmDialogRequest[] = [];
  const completionRequests: Array<Record<string, unknown>> = [];
  const modelRequests: Array<Record<string, unknown>> = [];
  const fimRequests: Array<Record<string, unknown>> = [];
  const wisp = { providerId: "local-provider", modelId: "philipjohnbasile/Wisp-2-0.8B-MLX-8bit" };
  const host = createEditorCompletionService({
    currentModel: async () => selection,
    describeProvider: (selectedProviderId) =>
      selectedProviderId === "local-provider"
        ? {
            providerId: selectedProviderId,
            name: "Local model",
            apiType: "openai-chat-completions",
            baseUrl: "http://127.0.0.1:9000/v1",
            local: true,
            keyless: true,
            privacyFilter: false,
            engine: false,
          }
        : {
            providerId,
            name: "Remote model",
            apiType: "openai-chat-completions",
            baseUrl: "https://models.example.invalid/v1",
            local: false,
            keyless: false,
            privacyFilter: false,
            engine: false,
          },
    fileAllowed: async () => true,
    fetch: async (_url, init) => {
      fimRequests.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      return new Response(JSON.stringify({ choices: [{ text: " + 1" }] }));
    },
    generateText: async (params) => {
      modelRequests.push(params as unknown as Record<string, unknown>);
      return { text: "42;" };
    },
  });
  const service = {
    ...host,
    complete: async (request: Record<string, unknown>) => {
      completionRequests.push(request);
      return host.complete(request as never);
    },
  };
  useFileEditorSettings.getState().update({
    ...DEFAULT_FILE_EDITOR_SETTINGS,
    aiCompletions: true,
    completionDelayMs: 100,
    completionConsentProviderIds: [],
    inlineCompletionConsentProviderIds: [],
    editFlowConsentProviderIds: [],
  });

  let status: CompletionStatus | null = null;
  function Harness() {
    const [currentStatus, setCurrentStatus] = useState<CompletionStatus | null>(null);
    const settings = useFileEditorSettings((state) => state.settings);
    const [text, setText] = useState("const answer = ");
    status = currentStatus;
    const allow = useCallback(async () => {
      const confirmed = await confirmInlineCompletionConsent({
        status: currentStatus,
        fileName: "main.txt",
        confirm: async (request) => {
          description.push(request);
          return true;
        },
      });
      return confirmed;
    }, [currentStatus]);
    return createElement(
      "div",
      null,
      createElement(CompletionStatusChip, { status: currentStatus, onAllowRemote: allow }),
      createElement(CodeEditorView, {
        handleRef: null,
        fileName: "main.txt",
        path,
        workspacePath,
        text,
        baseText: "const answer = ",
        baseVersion: "fixture-1",
        indentUnit: "  ",
        fontSizePx: 14,
        dark: false,
        settings,
        gitService: null,
        blameLabels: { notCommitted: "Not committed" },
        vim: {
          save: async () => true,
          isDirty: () => false,
          close: () => undefined,
          discard: () => undefined,
          notify: () => undefined,
        },
        onChange: setText,
        onFocus: () => undefined,
        onSelectionChange: () => undefined,
        onComposingChange: () => undefined,
        onStatus: () => undefined,
        onVimModeChange: () => undefined,
        completionService: service as never,
        onCompletionStatus: setCurrentStatus,
      }),
    );
  }

  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () => root.render(createElement(Harness)));
    await waitFor(
      () => status?.kind === "ready",
      "the local provider attaches the production completion caller",
    );
    assert.match(status?.text ?? "", /Local model · qwen2.5-coder/u);
    const view = EditorView.findFromDOM(document.querySelector(".cm-content") as HTMLElement);
    assert.ok(view, "the production CodeEditorView mounted");
    await act(async () =>
      view.dispatch({
        selection: EditorSelection.cursor(view.state.doc.length),
        userEvent: "select",
      }),
    );

    selection = { providerId, modelId: "remote-coder" };
    await act(async () => type(view, " "));
    await waitFor(
      () => status?.kind === "needs-consent",
      "the Host refusal refreshes the provider binding and offers consent",
    );
    assert.equal(status?.providerId, providerId);
    assert.equal(status?.providerName, "Remote model");
    assert.equal(status?.modelId, "remote-coder");
    assert.equal(
      completionRequests.length,
      1,
      "the Local Host rejects the changed provider before sending it onward",
    );
    assert.equal(completionRequests[0]!.remoteConsentProviderId, undefined);
    assert.equal(modelRequests.length, 0, "the model receives no code before consent");

    const allowButton = document.querySelector<HTMLButtonElement>(
      "[data-testid='file-editor-completions-allow']",
    );
    assert.ok(allowButton, "the status row offers the remote provider consent action");
    await act(async () =>
      allowButton.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true })),
    );
    await waitFor(
      () => status?.kind === "ready",
      "the confirmation installs the completion source",
    );
    assert.equal(description.length, 1);
    assert.match(description[0]!.title, /Remote model/u);
    assert.match(description[0]!.description ?? "", /main\.txt/u);
    assert.match(description[0]!.description ?? "", /does not allow project-wide Edit Flow/u);
    assert.deepEqual(useFileEditorSettings.getState().settings.inlineCompletionConsentProviderIds, [
      providerId,
    ]);
    assert.deepEqual(
      useFileEditorSettings.getState().settings.completionConsentProviderIds,
      [],
      "cursor consent does not grant Edit Flow",
    );
    assert.deepEqual(useFileEditorSettings.getState().settings.editFlowConsentProviderIds, []);

    await act(async () => type(view, "x"));
    await waitFor(
      () => Boolean(document.querySelector(".cm-ghost-text")),
      "the approved request becomes visible as ghost text",
    );
    assert.equal(completionRequests.length, 2);
    assert.equal(
      completionRequests[1]!.remoteConsentProviderId,
      providerId,
      "the grant is bound to the described provider id",
    );
    assert.equal(modelRequests.length, 1);
    assert.equal(modelRequests[0]!.querySource, "editor_completion");
    const tab = new dom.window.KeyboardEvent("keydown", {
      key: "Tab",
      keyCode: 9,
      bubbles: true,
      cancelable: true,
    });
    await act(async () => view.contentDOM.dispatchEvent(tab));
    assert.equal(tab.defaultPrevented, true);
    assert.ok(
      view.state.doc.toString().endsWith("42;"),
      `Tab accepts the remote model's completion: ${view.state.doc.toString()}`,
    );

    const peers = ["old.txt", "peer.txt", "foreign.txt", "other.py", "credentials.txt", "recent.txt"];
    for (const name of peers) {
      const peer = join(workspacePath, name);
      writeFileSync(peer, name);
      const key = getFileEditorDraftKey({ workspacePath, path: peer,
        workspaceIdentity: name === "foreign.txt" ? "remote:other" : workspacePath });
      const store = useFileEditorDraftStore.getState();
      store.load(key, name, { sha256: "fixture", mtimeMs: 1, size: name.length }, true);
      store.viewed(key);
    }
    await act(async () => useFileEditorSettings.getState().update({ completionModel: wisp }));
    await waitFor(() => status?.kind === "ready" && status.text.includes("Wisp-2"), "the editor reattaches to Wisp");
    await act(async () => type(view, " "));
    await waitFor(() => Boolean(document.querySelector(".cm-ghost-text")), "local Wisp ghost text is rendered");
    assert.deepEqual(completionRequests.at(-1)?.modelOverride, wisp);
    assert.equal(completionRequests.at(-1)?.remoteConsentProviderId, undefined);
    assert.equal(fimRequests[0]?.model, wisp.modelId);
    assert.deepEqual(completionRequests.at(-1)?.contextPaths, ["recent.txt", "peer.txt"].map((name) => join(workspacePath, name)));
    assert.match(String(fimRequests[0]?.prompt), /^<\|repo_name\|>workspace\n<\|file_sep\|>recent.txt.*<\|file_sep\|>peer.txt.*<\|fim_prefix\|>.*<\|fim_middle\|>$/su);
    assert.equal(status?.warmCompletion, undefined);
    await act(async () => type(view, "x"));
    await waitFor(() => status?.warmCompletion !== undefined, "only a repeat Wisp completion reports warm latency");
    assert.equal(modelRequests.length, 1, "switching the editor target sends no more code to chat");
    assert.deepEqual(selection, { providerId, modelId: "remote-coder" });
  } finally {
    await act(async () => root.unmount());
    useFileEditorSettings.getState().update(DEFAULT_FILE_EDITOR_SETTINGS);
    useFileEditorDraftStore.setState({ drafts: {}, recentEditorKeys: [] });
    rmSync(workspacePath, { recursive: true, force: true });
  }
});

test("first-enable Settings consent is stored only as cursor-context permission", async () => {
  const providerId = "settings-remote-provider";
  const confirmations: ConfirmDialogRequest[] = [];
  const originalConfirm = useConfirmDialogStore.getState().requestConfirmation;
  useConfirmDialogStore.setState({
    requestConfirmation: async (request) => {
      confirmations.push(request);
      return true;
    },
  });
  useFileEditorSettings.getState().update({
    ...DEFAULT_FILE_EDITOR_SETTINGS,
    completionConsentProviderIds: [],
    inlineCompletionConsentProviderIds: [],
    editFlowConsentProviderIds: [],
  });
  const services = {
    editorCompletionService: {
      async listFimComparisonModels() { return []; },
      async describe() {
        return {
          available: true,
          providerId,
          providerName: "Settings remote",
          modelId: "remote-coder",
          local: false,
          path: "chat",
        };
      },
    },
  } as never;
  const root = createRoot(document.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        createElement(ServiceProvider, { services }, createElement(AiCompletionSettingsRows)),
      ),
    );
    const toggle = document.querySelector<HTMLButtonElement>(
      "[data-testid='file-editor-setting-aiCompletions']",
    );
    assert.ok(toggle, "AI completions setting is rendered");
    await act(async () => toggle.click());
    await waitFor(
      () => useFileEditorSettings.getState().settings.aiCompletions,
      "the setting turns on after approval",
    );
    assert.equal(confirmations.length, 1);
    assert.match(confirmations[0]!.description ?? "", /does not allow project-wide Edit Flow/u);
    assert.deepEqual(useFileEditorSettings.getState().settings.inlineCompletionConsentProviderIds, [
      providerId,
    ]);
    assert.deepEqual(
      useFileEditorSettings.getState().settings.completionConsentProviderIds,
      [],
      "a cursor-only Settings grant is not an Edit Flow grant",
    );
  } finally {
    await act(async () => root.unmount());
    useConfirmDialogStore.setState({ requestConfirmation: originalConfirm });
    useFileEditorSettings.getState().update(DEFAULT_FILE_EDITOR_SETTINGS);
  }
});

after(() => dom.window.close());
