import React, { useEffect, useRef, useState } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import {
  $createParagraphNode,
  $createTextNode,
  $getRoot,
  $getSelection,
  $isRangeSelection,
  COPY_COMMAND,
  FORMAT_TEXT_COMMAND,
  HISTORY_PUSH_TAG,
  REDO_COMMAND,
  UNDO_COMMAND,
} from "lexical";
import { ServiceProvider } from "../../packages/ui/src/hooks/useServices.js";
import { PlatformProvider } from "../../packages/ui/src/hooks/usePlatform.js";
import { OrvletIntlProvider } from "../../packages/ui/src/i18n/IntlProvider.js";
import { TabStoreProvider } from "../../packages/ui/src/store/TabStoreProvider.js";
import { TooltipProvider } from "../../packages/ui/src/components/ui/tooltip.js";
import { useSettings } from "../../packages/ui/src/hooks/useSettingService.js";
import { PlainTextComposerSetting } from "../../packages/ui/src/settings/PlainTextComposerSetting.js";
import {
  LexicalChatInput,
  type LexicalChatInputHandle,
} from "../../packages/ui/src/LexicalChatInput.js";
import {
  $createPromptMentionNode,
  $isPromptMentionNode,
} from "../../packages/ui/src/mentions/nodes/PromptMentionNode.js";
import { useComposerAttachments } from "../../packages/ui/src/v4/composer/useComposerAttachments.js";

declare global {
  interface Window {
    plainComposerFixture: {
      getSettings(): Promise<AppSettings>;
      updateSettings(patch: Partial<AppSettings>): Promise<void>;
    };
    composerProbe: Record<string, (...args: any[]) => any>;
  }
}
const services = {
  settingService: {
    get: () => window.plainComposerFixture.getSettings(),
    update: (patch: Partial<AppSettings>) => window.plainComposerFixture.updateSettings(patch),
  },
  subagentsService: { list: async () => ({ agents: [], capability: null }) },
  promptAttachmentTransferService: {},
} as unknown as IServiceAccessor;
const mention = {
  id: "notes",
  category: "files" as const,
  label: "notes.md",
  value: "docs/notes.md",
  markdown: "[@notes.md](docs/notes.md)",
  data: { path: "docs/notes.md" },
};
const attachment = {
  ref: "attachment://existing-attachment",
  fileName: "notes.txt",
  mime: "text/plain",
  bytes: 8,
};
function Fixture() {
  const { settings, loading } = useSettings();
  const api = useRef<LexicalChatInputHandle | null>(null);
  const originalEditor = useRef<object | null>(null);
  const [blocked, setBlocked] = useState(false);
  const [submitted, setSubmitted] = useState<string[]>([]);
  const attachments = useComposerAttachments({
    workspacePath: "/fixture/plain-composer",
    scopeId: "plain",
    attachmentSessionId: "fixture-session",
    attachmentPut: async () => {
      throw new Error("Unexpected upload");
    },
    listenAddToChatEvents: false,
  });
  useEffect(() => {
    attachments.restoreSessionOwnedAttachments([attachment]);
  }, [attachments.restoreSessionOwnedAttachments]);
  useEffect(() => {
    const timer = setInterval(() => {
      const handle = api.current;
      const editor = handle?.getLexicalEditor?.();
      if (!handle || !editor) return;
      originalEditor.current ??= editor;
      window.composerProbe = {
        seed() {
          editor.update(
            () => {
              const root = $getRoot();
              root.clear();
              const text = $createTextNode("**literal** ").setFormat("bold").setStyle("color:red");
              root.append($createParagraphNode().append(text, $createPromptMentionNode(mention)));
              text.selectEnd();
            },
            { tag: HISTORY_PUSH_TAG },
          );
        },
        snapshot() {
          return editor.getEditorState().read(() => ({
            canonical: handle.getMarkdown(),
            sameEditor: originalEditor.current === editor,
            composing: editor.isComposing(),
            settings: settings?.composerPlainText,
            nodes: $getRoot()
              .getAllTextNodes()
              .map((node) => ({
                text: node.getTextContent(),
                format: node.getFormat(),
                style: node.getStyle(),
                mention: $isPromptMentionNode(node) ? node.getMention() : null,
                plain: $isPromptMentionNode(node) ? node.isPlainText() : null,
              })),
            selection: $isRangeSelection($getSelection())
              ? {
                  anchor: ($getSelection() as any).anchor.offset,
                  focus: ($getSelection() as any).focus.offset,
                }
              : null,
            json: editor.getEditorState().toJSON(),
            submitted,
            attachments: attachments.attachments.map((item) => item.attachmentRef),
          }));
        },
        copy() {
          editor.update(
            () => {
              $getRoot().select(0, $getRoot().getChildrenSize());
            },
            { discrete: true },
          );
          const data = new DataTransfer();
          editor.dispatchCommand(COPY_COMMAND, new ClipboardEvent("copy", { clipboardData: data }));
          return data.getData("text/plain");
        },
        paste() {
          handle.focus();
          editor.update(
            () => {
              $getRoot().selectEnd();
            },
            { discrete: true },
          );
          const data = new DataTransfer();
          data.setData("text/plain", "\n<b>literal paste</b>");
          data.setData("text/html", "<b style='color:red'>rich HTML</b>");
          editor
            .getRootElement()!
            .dispatchEvent(
              new ClipboardEvent("paste", { bubbles: true, cancelable: true, clipboardData: data }),
            );
        },
        format() {
          return editor.dispatchCommand(FORMAT_TEXT_COMMAND, "bold");
        },
        edit(text: string) {
          editor.update(
            () => {
              $getRoot().getAllTextNodes().at(-1)!.insertAfter($createTextNode(text));
              $getRoot().selectEnd();
            },
            { tag: HISTORY_PUSH_TAG },
          );
        },
        undo() {
          editor.dispatchCommand(UNDO_COMMAND, undefined);
        },
        redo() {
          editor.dispatchCommand(REDO_COMMAND, undefined);
        },
        importState(json: unknown) {
          handle.setEditorStateJson(JSON.stringify(json));
        },
        composition(start: boolean) {
          editor.update(
            () => {
              $getRoot().getAllTextNodes()[0].selectEnd();
            },
            { discrete: true },
          );
          editor
            .getRootElement()!
            .dispatchEvent(
              new CompositionEvent(start ? "compositionstart" : "compositionend", {
                bubbles: true,
                data: "",
              }),
            );
        },
        setBlocked: (value: boolean) => setBlocked(value),
        focus: () => handle.focus(),
        preparedAttachments: () => attachments.prepareForSend(),
      };
    }, 20);
    return () => clearInterval(timer);
  }, [settings, submitted, attachments]);
  return (
    <main data-ready={String(!loading && Boolean(settings))}>
      <h1>Plain-text composer acceptance</h1>
      <PlainTextComposerSetting />
      <LexicalChatInput
        workspacePath="/fixture/plain-composer"
        taskId={null}
        inputTestId="plain-composer"
        editorApiRef={api}
        enableMentionPanel={false}
        submitDisabled={blocked}
        onPaste={attachments.handlePaste}
        onSubmit={(text) => {
          setSubmitted((items) => [...items, text]);
          return false;
        }}
      />
      <output data-testid="attachment-count">{attachments.attachments.length}</output>
    </main>
  );
}
createRoot(document.getElementById("root")!).render(
  <OrvletIntlProvider>
    <ServiceProvider services={services}>
      <PlatformProvider platform={{} as IPlatformService}>
        <TabStoreProvider>
          <TooltipProvider>
            <Fixture />
          </TooltipProvider>
        </TabStoreProvider>
      </PlatformProvider>
    </ServiceProvider>
  </OrvletIntlProvider>,
);
