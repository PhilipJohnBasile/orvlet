// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/wave2dComposerErgonomics.test.tsx
// Covers Wave 2D: McpSignInAction UI, non-blocking upload send, @model override,
// hover Reply inset quote cards, cross-composer snapshot chips, and /clear parsing.

import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { registerHooks } from "node:module";
import { $getRoot, $selectAll, COPY_COMMAND, PASTE_COMMAND, getNearestEditorFromDOMNode } from "lexical";
import type { IPlatformService } from "@orvlet/shared";
import type { ConversationComposerSendOptions, ConversationComposerSendResult } from "../src/v4/ConversationComposer.js";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { detectExternalMcpSignInPrompt } from "@orvlet/shared/external-mcp-signin";
import { createExternalMcpSignInController } from "@orvlet/services/credential/externalMcpSignIn";
import type { IServiceAccessor, ModelSelectionView } from "@orvlet/services";
import { McpSignInAction } from "../src/v4/McpSignInAction.js";
import { PendingUploadSendBanner } from "../src/v4/composer/PendingUploadSendBanner.js";
import { usePendingUploadSend } from "../src/v4/composer/usePendingUploadSend.js";
import type { UploadAttachmentStatusLike } from "../src/v4/composer/pendingUploadSend.js";

import { applyComposerModelOverride } from "../src/v4/composer/modelMentionOverride.js";
import { ModelOverrideChip } from "../src/v4/composer/ModelOverrideChip.js";
import {
  buildQuoteReplyAttachment,
  onQuoteReplyInsert,
  requestQuoteReplyInsert,
} from "../src/lib/quoteReplyContext.js";
import { QuoteReplyChip } from "../src/v4/composer/QuoteReplyChip.js";
import {
  parseComposerPromptContexts,
  serializeComposerPromptContexts,
} from "../src/v4/composer/composerPromptContexts.js";

import { parseV4VisibleSlashCommand } from "../src/v4/slashCommands.js";
import { createSideChatReferenceAttachment, requestAddSideChatReference } from "../src/lib/sideChatReference.js";
import { createConversationSelectionReference, dispatchConversationSelectionAdd, getConversationSelectionReferenceScope } from "../src/lib/conversationSelectionReference.js";
import { dispatchCodeCommentAddToChat } from "../src/lib/codeCommentContext.js";

Object.assign(globalThis, { React, Image: testDom.window.Image });
registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg|mp3|wav)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});

const { buildModelMentionItems } = await import("../src/mentions/providers/modelMentionProvider.js");
const {
  buildComposerClipboardSnapshot,
  extractComposerContextsFromSnapshot,
  readComposerSnapshotFromClipboardData,
  writeComposerSnapshotToClipboardData,
} = await import("../src/v4/composer/copySnapshot.js");

function mount(node: React.ReactElement) {
  const container = testDom.window.document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(node);
  });
  return {
    container,
    rerender: (next: React.ReactElement) => {
      act(() => {
        root.render(next);
      });
    },
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

test("McpSignInAction renders inline and updates live pending -> completed status", async () => {
  let resolveOpen!: (result: { opened: boolean }) => void;
  const opened: string[] = [];
  const prompt = detectExternalMcpSignInPrompt({
    toolName: "mcp__linear__list_issues",
    errorMessage: "401 Unauthorized. Open https://auth.linear.app/oauth?state=123",
  });
  assert.ok(prompt);

  const controller = createExternalMcpSignInController({
    openExternal: (url) => {
      opened.push(url);
      return new Promise((resolve) => {
        resolveOpen = resolve;
      });
    },
  });

  const view = mount(<McpSignInAction prompt={prompt} controller={controller} />);
  try {
    const rootEl = view.container.querySelector('[data-testid="mcp-signin-action"]');
    assert.ok(rootEl);
    assert.equal(rootEl.getAttribute("data-mcp-signin-status"), "idle");

    const button = view.container.querySelector<HTMLButtonElement>('[data-testid="mcp-signin-button"]');
    assert.ok(button);
    act(() => {
      button.click();
    });
    assert.equal(rootEl.getAttribute("data-mcp-signin-status"), "pending");
    assert.ok(view.container.querySelector('[data-testid="mcp-signin-pending"]'));

    await act(async () => {
      resolveOpen({ opened: true });
      await Promise.resolve();
    });
    assert.equal(rootEl.getAttribute("data-mcp-signin-status"), "completed");
    assert.deepEqual(opened, ["https://auth.linear.app/oauth?state=123"]);
  } finally {
    view.unmount();
  }
});

test("usePendingUploadSend dispatches once uploads settle and cancels cleanly on failure", () => {
  const dispatched: string[] = [];
  const failures: string[] = [];
  let stageRef: ReturnType<typeof usePendingUploadSend>["stageSend"] | null = null;

  function Harness({ attachments }: { attachments: readonly UploadAttachmentStatusLike[] }) {
    const api = usePendingUploadSend({
      attachments,
      scopeKey: "ws:task-1",
      onDispatchReady: (req) => dispatched.push(req.stagedId),
      onUploadFailure: (msg) => failures.push(msg),
    });
    stageRef = api.stageSend;
    return (
      <PendingUploadSendBanner
        waiting={api.isWaitingForUploads}
        remainingCount={api.remainingUploadCount}
        failureError={api.failureError}
        onCancelPendingSend={api.cancelPendingSend}
        onDismissError={api.clearFailureError}
      />
    );
  }

  const uploading: UploadAttachmentStatusLike[] = [
    { id: "a1", filename: "diagram.png", status: "uploading" },
  ];
  const view = mount(<Harness attachments={uploading} />);
  try {
    act(() => {
      stageRef!({ attachmentIds: ["a1"] });
    });
    assert.ok(view.container.querySelector('[data-testid="pending-upload-send-banner"]'));
    assert.equal(dispatched.length, 0);

    // Settling to ready dispatches exactly once.
    view.rerender(
      <Harness attachments={[{ id: "a1", filename: "diagram.png", status: "ready" }]} />,
    );
    assert.equal(dispatched.length, 1);
    assert.equal(view.container.querySelector('[data-testid="pending-upload-send-banner"]'), null);

    // Stage again, then fail upload -> cancels and shows error banner.
    view.rerender(
      <Harness attachments={[{ id: "a2", filename: "video.mp4", status: "uploading" }]} />,
    );
    act(() => {
      stageRef!({ attachmentIds: ["a2"] });
    });
    view.rerender(
      <Harness
        attachments={[
          { id: "a2", filename: "video.mp4", status: "failed", error: "Network reset" },
        ]}
      />,
    );
    assert.equal(dispatched.length, 1);
    assert.equal(failures.length, 1);
    assert.match(failures[0] ?? "", /video\.mp4 failed to upload/u);
    assert.ok(view.container.querySelector('[data-testid="pending-upload-send-error"]'));
  } finally {
    view.unmount();
  }
});

test("@model mention provider filters enabled models and overrides per-message submission", () => {
  const view = {
    revision: 1,
    providers: [
      {
        providerId: "anthropic",
        providerName: "Anthropic",
        config: { enabled: true },
        models: [
          { modelId: "claude-sonnet-4", config: { displayName: "Claude Sonnet 4", enabled: true } },
          { modelId: "claude-disabled", config: { displayName: "Disabled Model", enabled: false } },
        ],
      },
      {
        providerId: "openai",
        providerName: "OpenAI",
        config: { enabled: false },
        models: [{ modelId: "gpt-unavailable", config: { displayName: "Unavailable", enabled: true } }],
      },
    ],
  } as unknown as ModelSelectionView;

  const items = buildModelMentionItems(view, "model sonnet");
  assert.equal(items.length, 1);
  assert.equal(items[0]?.data?.modelOverride?.modelId, "claude-sonnet-4");

  const override = {
    ...items[0]!.data!.modelOverride!,
    selection: { providerId: "anthropic", modelId: "claude-sonnet-4" },
  };
  const updated = applyComposerModelOverride({ mode: "build" }, override);
  assert.deepEqual(updated.modelSelection, {
    providerId: "anthropic",
    modelId: "claude-sonnet-4",
  });

  let cleared = 0;
  const chipView = mount(
    <ModelOverrideChip override={override} onClear={() => { cleared += 1; }} />,
  );
  try {
    chipView.container.querySelector<HTMLButtonElement>('[data-testid="model-override-clear"]')?.click();
    assert.equal(cleared, 1);
  } finally {
    chipView.unmount();
  }
});

test("Hover Reply quote cards and cross-composer copy snapshot chips round-trip cleanly", () => {
  const receivedQuotes: string[] = [];
  const unsub = onQuoteReplyInsert((q) => receivedQuotes.push(q.excerpt));
  const quote = buildQuoteReplyAttachment({
    workspaceKey: "/repo/a",
    targetSessionId: "task-1",
    sourceRowId: 12,
    authorLabel: "Assistant",
    text: "Extract the parser into packages/shared.",
  });
  assert.ok(quote);
  requestQuoteReplyInsert(quote);
  unsub();
  assert.deepEqual(receivedQuotes, ["Extract the parser into packages/shared."]);

  const sideRef = createSideChatReferenceAttachment({
    workspacePath: "/repo/a",
    parentSessionId: "task-1",
    childSessionId: "side-42",
    title: "Auth exploration",
    summary: "Q: Loopback allowed?\nA: Yes, 127.0.0.1 and localhost.",
  });

  const serializedPrompt = serializeComposerPromptContexts("Follow up on this", {
    codeComments: [],
    conversationSelections: [],
    webElements: [],
    pptxElements: [],
    quoteReplies: [quote],
    sideChatReferences: [sideRef],
  });
  const parsedPrompt = parseComposerPromptContexts(serializedPrompt, { workspacePath: "/repo/a" });
  assert.equal(parsedPrompt.visibleContent, "Follow up on this");
  assert.equal(parsedPrompt.quoteReplies.length, 1);
  assert.equal(parsedPrompt.quoteReplies[0]?.excerpt, "Extract the parser into packages/shared.");
  assert.equal(parsedPrompt.sideChatReferences.length, 1);
  assert.equal(parsedPrompt.sideChatReferences[0]?.childSessionId, "side-42");

  // Copy snapshot from task-1 composer and paste into task-2 composer.
  const snapshot = buildComposerClipboardSnapshot({
    text: "Reuse this context",
    filePaths: [{ path: "src/index.ts" }],
    quoteReplies: [quote],
    sideChatReferences: [sideRef],
  });
  assert.ok(snapshot);
  const bag = new Map<string, string>();
  writeComposerSnapshotToClipboardData(
    { setData: (type, value) => bag.set(type, value) },
    snapshot,
  );
  const readBack = readComposerSnapshotFromClipboardData({
    getData: (type) => bag.get(type) ?? "",
  });
  assert.ok(readBack);
  const restored = extractComposerContextsFromSnapshot(readBack, {
    workspacePath: "/repo/b",
    sessionId: "task-2",
  });
  assert.equal(restored.text, "Reuse this context");
  assert.equal(restored.fileMentions[0]?.path, "src/index.ts");
  assert.equal(restored.quoteReplies[0]?.excerpt, "Extract the parser into packages/shared.");
  assert.equal(restored.sideChatReferences[0]?.childSessionId, "side-42");

  const quoteView = mount(<QuoteReplyChip quote={quote} />);
  try {
    assert.match(quoteView.container.textContent ?? "", /Replying to Assistant/u);
  } finally {
    quoteView.unmount();
  }
});

test("/clear parses as an in-place context-reset slash command", () => {
  assert.deepEqual(parseV4VisibleSlashCommand("/clear"), {
    kind: "clear",
    displayText: "/clear",
  });
  // With attachments or args, /clear is not hijacked.
  assert.equal(parseV4VisibleSlashCommand("/clear", [{ ref: "att-1" }]), null);
  assert.equal(parseV4VisibleSlashCommand("/clear extra"), null);
});

async function mountConversation(
  sessionId: string | null,
  text: string,
  onSendText: (text: string, options?: ConversationComposerSendOptions) => Promise<ConversationComposerSendResult>,
  { listen = true, workspaceIdentity }: { listen?: boolean; workspaceIdentity?: string } = {},
) {
  const { ConversationComposer } = await import("../src/v4/ConversationComposer.js");
  const { ServiceProvider } = await import("../src/hooks/useServices.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
  const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
  const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
  const services = {
    settingService: { get: async () => ({}), update: async () => ({}) },
    broadcastService: { send: async () => {}, onMessage: () => ({ dispose() {} }) },
    clientConfigService: { getSnapshot: async () => ({ pluginStoreOrder: null }) },
    orvletAgentService: {}, systemService: {}, credentialService: {}, skillsService: {},
    fileService: { stat: async () => ({ size: 0 }) },
  } as unknown as IServiceAccessor;
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const unmount = async () => {
    await act(async () => root.unmount());
    container.remove();
  };
  try {
    await act(async () => root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={{} as IPlatformService}>
          <ServiceProvider services={services}>
            <TabStoreProvider><TooltipProvider>
              <ConversationComposer snapshot={null} sessionId={sessionId} draftMode={sessionId === null}
                workspacePath="/repo/snapshot-fixture" workspaceIdentity={workspaceIdentity}
                composerDraft={{ text, updatedAt: 1 }} updateComposerContent={() => {}} replaceComposerDraft={() => {}}
                listenAddToChatEvents={listen} autoFocusEnabled={false} submissionReady
                createSubmissionFromComposer={() => ({ mode: "build", planEnabled: true })}
                attachmentPut={async () => { throw new Error("unexpected upload"); }}
                onStop={() => {}} onSelectModel={() => {}} onSelectThought={() => {}} onSwitchMode={() => {}}
                onSendText={onSendText}
              />
            </TooltipProvider></TabStoreProvider>
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ));
    const editor = getNearestEditorFromDOMNode(container.querySelector('[data-testid="v4-composer-input"]'));
    assert.ok(editor);
    return { container, editor, unmount };
  } catch (error) {
    await unmount();
    throw error;
  }
}

function clipboard() {
  const contents = new Map<string, string>();
  return {
    data: { setData: (type: string, value: string) => contents.set(type, value), getData: (type: string) => contents.get(type) ?? "" },
    event(type: string) {
      const event = new testDom.window.Event(type, { bubbles: true, cancelable: true });
      return Object.defineProperty(event, "clipboardData", { value: this.data }) as ClipboardEvent;
    },
  };
}

test("mounted composers copy and restore all five chip kinds without rebinding a file to another workspace", async () => {
  const { $createPromptMentionNode } = await import("../src/mentions/nodes/PromptMentionNode.js");
  const workspaceKey = "/repo/snapshot-fixture";
  const attachedPath = "/repo/snapshot-fixture/notes.txt";
  const { updateComposerAttachmentScope } = await import("../src/store/composerAttachmentUploadStore.js");
  const source = await mountConversation("source", "Reuse this context", async () => "blocked");
  const target = await mountConversation("target", "", async () => "blocked", { listen: false });
  const foreign = await mountConversation("foreign", "", async () => "blocked", { listen: false, workspaceIdentity: "remote:host:/repo/snapshot-fixture" });
  try {
    await act(async () => updateComposerAttachmentScope(`${workspaceKey}\0source`, () => [{
      id: "path-backed-attachment",
      filename: "notes.txt",
      localPath: attachedPath,
      mimeType: "text/plain",
      sizeBytes: 0,
      referenceOwnership: "composer",
      uploadStatus: "ready",
      uploadProgress: 100,
      operationId: "path-backed-attachment",
      autoRetryCount: 0,
      runtimeRebuildRetryCount: 0,
      staged: false,
      adopted: false,
      showComplete: false,
      localZeroCopy: true,
    }]));
    assert.ok(source.container.querySelector('[data-composer-file-attachments-row]'));
    await act(async () => {
      source.editor.update(() => {
        $getRoot().getLastDescendant()?.insertAfter($createPromptMentionNode({
          id: "file:src/index.ts", category: "files", value: "src/index.ts", label: "index.ts",
          markdown: "[index.ts](src/index.ts)",
          data: { kind: "file", relativePath: "src/index.ts", startLine: 3, endLine: 6 },
        }));
      }, { discrete: true });
      dispatchConversationSelectionAdd({
        targetSessionId: "source", workspaceKey,
        reference: createConversationSelectionReference({
          contentType: "markdown", sourceKey: "source-file", sourceTitle: "Design notes",
          path: "docs/design.md", text: "The selected excerpt",
        }),
      });
      requestQuoteReplyInsert(buildQuoteReplyAttachment({
        workspaceKey, targetSessionId: "source", sourceRowId: 5, text: "Replied-to text",
      })!);
      requestAddSideChatReference(createSideChatReferenceAttachment({
        workspacePath: workspaceKey, parentSessionId: "source", childSessionId: "child",
        title: "Side chat title", summary: "Side chat summary",
      }));
      dispatchCodeCommentAddToChat({
        workspacePath: workspaceKey, sourcePath: "src/index.ts", sourceTitle: "index.ts",
        startLine: 3, endLine: 6, comment: "Review this range", selectedText: "const example = true;",
      });
    });
    const copied = clipboard();
    await act(async () => source.editor.update(() => {
      $selectAll();
      assert.equal(source.editor.dispatchCommand(COPY_COMMAND, copied.event("copy")), true);
    }, { discrete: true }));
    const original = readComposerSnapshotFromClipboardData(copied.data);
    assert.ok(original);
    assert.deepEqual(original.chips.map((chip) => chip.kind), ["file", "file", "selection", "quote", "sideChat", "codeComment"]);
    assert.equal(original.chips.filter((chip) => chip.kind === "file")[1]?.path, attachedPath);
    assert.equal(original.text, "Reuse this context");
    assert.match(copied.data.getData("text/plain"), /@src\/index\.ts:3-6/u);

    const paste = async (view: typeof target) => act(async () => view.editor.update(() => {
      $getRoot().selectEnd();
      assert.equal(view.editor.dispatchCommand(PASTE_COMMAND, copied.event("paste")), true);
    }, { discrete: true }));
    await paste(target);
    await paste(target);
    await paste(foreign);
    assert.equal(getConversationSelectionReferenceScope("target", workspaceKey).length, 1);
    assert.equal(getConversationSelectionReferenceScope("source", workspaceKey).length, 1);
    assert.equal(getConversationSelectionReferenceScope("foreign", workspaceKey).length, 0);

    const roundTrip = clipboard();
    await act(async () => target.editor.update(() => {
      $selectAll();
      target.editor.dispatchCommand(COPY_COMMAND, roundTrip.event("copy"));
    }, { discrete: true }));
    const restored = readComposerSnapshotFromClipboardData(roundTrip.data);
    assert.ok(restored);
    assert.deepEqual(restored.chips.find((chip) => chip.kind === "file"), original.chips[0]);
    assert.deepEqual(restored.chips.filter((chip) => chip.kind === "file").map((chip) => chip.path), ["src/index.ts", attachedPath]);
    assert.equal(restored.chips.filter((chip) => chip.kind === "selection").length, 1);
    assert.deepEqual(restored.chips.find((chip) => chip.kind === "selection"), original.chips.find((chip) => chip.kind === "selection"));
    assert.equal(restored.chips.find((chip) => chip.kind === "quote")?.excerpt, "Replied-to text");
    assert.equal(restored.chips.find((chip) => chip.kind === "sideChat")?.summary, "Side chat summary");
    assert.deepEqual(restored.chips.filter((chip) => chip.kind === "codeComment"), original.chips.filter((chip) => chip.kind === "codeComment"));
    assert.doesNotMatch(restored.text, /\[index\.ts\]/u, "file appears only as a real mention");
    const foreignCopy = clipboard();
    await act(async () => foreign.editor.update(() => {
      $selectAll();
      foreign.editor.dispatchCommand(COPY_COMMAND, foreignCopy.event("copy"));
    }, { discrete: true }));
    assert.equal(readComposerSnapshotFromClipboardData(foreignCopy.data)?.chips.some((chip) => chip.kind === "file"), false);
  } finally {
    await foreign.unmount();
    await target.unmount();
    await source.unmount();
    updateComposerAttachmentScope(`${workspaceKey}\0source`, () => []);
  }
});

test("mounted composer validates, removes, and sends the schema once after acceptance in plan mode", async () => {
  const schema = { type: "object", properties: { summary: { type: "string" } }, additionalProperties: false };
  const sends: Array<ConversationComposerSendOptions | undefined> = [];
  const view = await mountConversation(null, "Summarize the changes", async (_text, options) => {
    sends.push(options);
    return sends.length === 1 ? "blocked" : "sent";
  });
  const query = <T extends HTMLElement,>(id: string) => document.querySelector<T>(`[data-testid="${id}"]`);
  const click = async (id: string) => {
    const node = query<HTMLButtonElement>(id);
    assert.ok(node, id);
    await act(async () => node.click());
  };
  const change = async (value: string) => {
    const input = query<HTMLTextAreaElement>("composer-output-schema-input");
    assert.ok(input);
    await act(async () => {
      Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(input, value);
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
  };
  try {
    await click("v4-composer-options");
    await click("composer-output-schema-trigger");
    for (const [value, error] of [
      ["{", /Invalid JSON/u],
      ["[]", /JSON object/u],
      ['{"type":"unknown"}', /valid JSON Schema/u],
      [JSON.stringify({ description: "é".repeat(16_384) }), /32 KB/u],
    ] as const) {
      await change(value);
      await click("composer-output-schema-apply");
      assert.match(document.querySelector('[role="alert"]')?.textContent ?? "", error);
      assert.equal(query("composer-output-schema-chip"), null);
    }
    await change(JSON.stringify(schema));
    await click("composer-output-schema-apply");
    assert.ok(query("composer-output-schema-chip"));
    await act(async () => query("composer-output-schema-chip")?.querySelector("button")?.click());
    assert.equal(query("composer-output-schema-chip"), null);

    await click("v4-composer-options");
    await click("composer-output-schema-trigger");
    await change(JSON.stringify(schema));
    await click("composer-output-schema-apply");
    await click("v4-composer-send");
    assert.deepEqual(sends[0]?.outputSchema, schema);
    assert.equal(sends[0]?.submission?.planEnabled, true);
    assert.ok(query("composer-output-schema-chip"), "refused send retains the schema");
    await click("v4-composer-send");
    assert.deepEqual(sends[1]?.outputSchema, schema);
    assert.equal(query("composer-output-schema-chip"), null, "accepted send consumes the schema");
  } finally {
    await view.unmount();
  }
});
