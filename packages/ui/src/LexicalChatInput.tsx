/* eslint-disable max-lines */
/**
 * LexicalChatInput — A Lexical-based chat input box
 *
 * A Lexical-based chat input box supporting slash commands and mention tags.
 * - Enter to send, Shift+Enter for a new line
 * - Supports IME input
 * - Auto height (3 rows by default, then scrolls)
 * - Disabled state
 * - `/` / `@` trigger panels via SlashCommandPlugin / MentionPlugin
 *
 * A standalone input display shell that does not carry session orchestration logic; it only integrates in three places:
 * 1. useChatViewActiveTaskProvider from @/v4/activeTaskProvider.js (to read the text);
 * 2. ChatComposerPasteEvent, the structure type exported for this document;
 * 3. enableMentionPanel controls whether the mention panel is used; slash commands always read the CLI workspace catalog.
 */
import { $getPromptMarkdown } from "@/mentions/promptSerialization.js";
import { ShellCommandHintPlugin } from "@/prompt-editor/ShellCommandHintPlugin.js";
import {
  TemplateSlotsPlugin,
  finalizeTemplateSlotText,
} from "@/prompt-editor/TemplateSlotsPlugin.js";
import { EmojiShortcodePlugin } from "@/prompt-editor/EmojiShortcodePlugin.js";
import { PlainTextComposerPlugin } from "@/prompt-editor/PlainTextComposerPlugin.js";
import { MarkdownEditingPlugin } from "@/prompt-editor/MarkdownEditingPlugin.js";
import { MarkdownStylingPlugin } from "@/prompt-editor/MarkdownStylingPlugin.js";
import { PromptClipboardPlugin, type PromptClipboardCallbacks } from "@/mentions/PromptClipboardPlugin.js";
import { CiteCommentPlugin } from "@/mentions/CiteCommentPlugin.js";
import { CitationNode, CitationScopeContext, citationEditorScope, $isCitationNode } from "@/mentions/nodes/CitationNode.js";
import { parseCiteChipId } from "@/lib/citeChip.js";
import {
  resolveComposerKeyAction,
  shouldBareEnterFallThroughToNewline,
  shouldBareEnterInsertNewlineInMultilineDraft,
} from "@/shortcuts/composerShortcuts.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { useEffectiveShortcutBindings } from "@/shortcuts/useShortcutBindings.js";
import { useCallback, useEffect, useMemo, useRef } from "react";
import { LexicalComposer } from "@lexical/react/LexicalComposer";
import { PlainTextPlugin } from "@lexical/react/LexicalPlainTextPlugin";
import { ContentEditable } from "@lexical/react/LexicalContentEditable";
import { HistoryPlugin } from "@lexical/react/LexicalHistoryPlugin";
import { useLexicalComposerContext } from "@lexical/react/LexicalComposerContext";
import {
  $createLineBreakNode,
  $createParagraphNode,
  $createTextNode,
  $getSelection,
  $getNodeByKey,
  $setSelection,
  $getRoot,
  $isParagraphNode,
  $isRangeSelection,
  $isTextNode,
  KEY_ARROW_DOWN_COMMAND,
  KEY_ARROW_UP_COMMAND,
  KEY_BACKSPACE_COMMAND,
  COMMAND_PRIORITY_HIGH,
  KEY_ENTER_COMMAND,
  type EditorState,
  type LexicalEditor,
} from "lexical";
import { SlashCommandPlugin } from "./SlashCommandPlugin.js";
import type { AppSlashCommand } from "./slashCommandHelpers.js";
import { MentionPlugin } from "./mentions/MentionPlugin.js";
import { FileMentionModePlugin } from "./mentions/FileMentionModePlugin.js";
import { useChatViewActiveTaskProvider } from "@/v4/activeTaskProvider.js";
import {
  $createPromptMentionNode,
  $isPromptMentionNode,
  PromptMentionNode,
} from "./mentions/nodes/PromptMentionNode.js";
import { logger } from "./logger.js";
import { navigatePromptHistory } from "./lib/promptHistory.js";
import type { MentionItemData } from "@/mentions/mentionTypes.js";
import type { ComposerMentionPrefill } from "@/store/orvletSessionStoreTypes.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { ComposerV508Plugins, type ComposerV508Extensions } from "@/prompt-editor/ComposerV508Plugins.js";

/** The previous useChatComposer has been deleted; the event attachment is the minimal structure type (compatible with the ClipboardEvent structure). */
export interface ChatComposerPasteEvent {
  clipboardData: DataTransfer | null;
  preventDefault: () => void;
  stopPropagation?: () => void;
}

export interface LexicalChatInputHandle {
  clear: () => void;
  focus: () => void;
  getEditorState: () => EditorState;
  getMarkdown: () => string;
  /** The text to send: untouched template slot markers removed (specs/prompt-template-slots.md). */
  getSubmitMarkdown?: () => string;
  getText: () => string;
  appendText: (text: string) => void;
  appendFileMention: (
    label: string,
    value: string,
    markdown: string,
    data?: MentionItemData,
    trailingText?: string,
  ) => void;
  prependMentionIfMissing: (mention: ComposerMentionPrefill) => boolean;
  setMention: (mention: ComposerMentionPrefill, trailingText?: string) => void;
  insertMention: (mention: ComposerMentionPrefill, selectionState?: EditorState) => void;
  /** Row 3139: settle a pending (dashed) chip by id once its payload fetch ends; unknown ids are ignored. */
  settleMention: (id: string, settlement: { label?: string; markdown?: string; settled?: boolean }) => void;
  setText: (text: string) => void;
  setTextWithPluginMentions: (text: string) => void;
  setEditorStateJson: (editorStateJson: string) => void;
  setSkillMention: (skillName: string, markdown?: string, trailingText?: string) => void;
  setSlashCommandMention: (commandName: string, markdown?: string, trailingText?: string) => void;
  /** The editor itself, for dictation's live insertion at the cursor (specs/voice-input.md). */
  getLexicalEditor?: () => LexicalEditor;
}

interface LexicalEnterSubmitOptions {
  allowSubmitWhenEmpty?: boolean;
  ctrlKey?: boolean;
  enterSubmits: boolean;
  isComposing?: boolean;
  metaKey?: boolean;
  shiftKey?: boolean;
  text: string;
}

interface LexicalModifiedEnterSubmitOptions {
  allowSubmitWhenEmpty?: boolean;
  ctrlKey?: boolean;
  isComposing?: boolean;
  metaKey?: boolean;
  modifiedEnterSubmits: boolean;
  shiftKey?: boolean;
  text: string;
}

type LexicalSubmitResult = boolean | void;

interface LeadingChineseSlashAliasInputOptions {
  data: string | null;
  inputType: string;
  isAtEditorStart: boolean;
  isComposing?: boolean;
}

const CHINESE_SLASH_ALIAS = "、";
const STANDARD_SLASH_TRIGGER = "/";

import { HISTORY_NAVIGATION_UPDATE_TAG, PROGRAMMATIC_UPDATE_TAG } from "./lib/editorUpdateTags.js";

function shouldSubmitLexicalEnter({
  allowSubmitWhenEmpty = false,
  ctrlKey = false,
  enterSubmits,
  isComposing = false,
  metaKey = false,
  shiftKey = false,
  text,
}: LexicalEnterSubmitOptions): boolean {
  if (!enterSubmits) {
    return false;
  }
  if (shiftKey || ctrlKey || metaKey || isComposing) {
    return false;
  }
  return Boolean(text.trim() || allowSubmitWhenEmpty);
}

function shouldSubmitLexicalModifiedEnter({
  allowSubmitWhenEmpty = false,
  ctrlKey = false,
  isComposing = false,
  metaKey = false,
  modifiedEnterSubmits,
  shiftKey = false,
  text,
}: LexicalModifiedEnterSubmitOptions): boolean {
  return (
    modifiedEnterSubmits &&
    (ctrlKey || metaKey) &&
    !shiftKey &&
    !isComposing &&
    Boolean(text.trim() || allowSubmitWhenEmpty)
  );
}

function shouldResetLexicalEditorAfterSubmit(result: LexicalSubmitResult): boolean {
  return result !== false;
}

function shouldNormalizeLeadingChineseSlashAliasInput({
  data,
  inputType,
  isAtEditorStart,
  isComposing = false,
}: LeadingChineseSlashAliasInputOptions): boolean {
  return (
    data === CHINESE_SLASH_ALIAS && inputType === "insertText" && isAtEditorStart && !isComposing
  );
}

/** The editor's content; mention nodes will come out here as markdown */
function getEditorMarkdown(editorState: EditorState): string {
  let text = "";
  editorState.read(() => {
    text = $getPromptMarkdown();
  });
  return text;
}

function replaceEditorText(editor: LexicalEditor, text: string) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();

      // Lexical emits two newlines between paragraphs and one for a line break.
      for (const block of text.replace(/\r\n?/gu, "\n").split("\n\n")) {
        const paragraph = $createParagraphNode();
        for (const [index, line] of block.split("\n").entries()) {
          if (index > 0) paragraph.append($createLineBreakNode());
          if (line) paragraph.append($createTextNode(line));
        }
        root.append(paragraph);
      }

      root.getLastChild()?.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

const INLINE_PLUGIN_MENTION_PATTERN =
  /\[@((?:\\.|[^\]])+)\]\(plugin:\/\/([a-zA-Z0-9._-]+@[a-zA-Z0-9._-]+)\)/g;

function replaceEditorTextWithPluginMentions(editor: LexicalEditor, text: string) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      for (const line of text.split("\n\n")) {
        const paragraph = $createParagraphNode();
        let cursor = 0;
        for (const match of line.matchAll(INLINE_PLUGIN_MENTION_PATTERN)) {
          const start = match.index ?? 0;
          if (start > cursor) paragraph.append($createTextNode(line.slice(cursor, start)));
          const markdown = match[0];
          const label = match[1]?.replaceAll("\\]", "]").replaceAll("\\[", "[") ?? "";
          const pluginId = match[2] ?? "";
          paragraph.append(
            $createPromptMentionNode({
              id: `plugin:${pluginId}`,
              category: "plugins",
              label,
              value: pluginId,
              markdown,
              data: { pluginId },
            }),
          );
          cursor = start + markdown.length;
        }
        if (cursor < line.length || paragraph.getChildrenSize() === 0) {
          paragraph.append($createTextNode(line.slice(cursor)));
        }
        root.append(paragraph);
      }
      root.getLastChild()?.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function replaceEditorWithMention(
  editor: LexicalEditor,
  mention: ComposerMentionPrefill,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      // Pre-filled retain spaces for users to continue to enter directly; the correctness of the selected area is TextNode The text/DOM Contract is guaranteed.
      const trailing = $createTextNode(trailingText || " ");
      paragraph.append($createPromptMentionNode(mention), trailing);
      root.append(paragraph);
      trailing.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

/**
 * In the beginning of the draft structure mention, At the same time, the preservation is Lexical Node and paragraphs.
 *
 * cannot pass getMarkdown → setMention to rebuild: setMention It is a replacement, it will be the old mention
 * Setting as normal TextNode Returning the editor, resulting in the Plugin / file / Skill chip to lower levels.
 */
function prependEditorMentionIfMissing(
  editor: LexicalEditor,
  mention: ComposerMentionPrefill,
): boolean {
  let inserted = false;
  editor.update(
    () => {
      const root = $getRoot();
      const alreadyPresent = root
        .getAllTextNodes()
        .some(
          (node) =>
            $isPromptMentionNode(node) &&
            node.getMention().category === mention.category &&
            node.getMention().value === mention.value,
        );
      if (alreadyPresent) return;

      const mentionNode = $createPromptMentionNode(mention);
      const separator = $createTextNode(" ");
      const firstBlock = root.getFirstChild();
      if ($isParagraphNode(firstBlock)) {
        const firstInline = firstBlock.getFirstChild();
        if (firstInline) {
          firstInline.insertBefore(mentionNode);
          mentionNode.insertAfter(separator);
        } else {
          firstBlock.append(mentionNode, separator);
        }
      } else {
        const paragraph = $createParagraphNode().append(mentionNode, separator);
        if (firstBlock) firstBlock.insertBefore(paragraph);
        else root.append(paragraph);
      }
      separator.selectEnd();
      inserted = true;
    },
    { discrete: true, tag: PROGRAMMATIC_UPDATE_TAG },
  );
  return inserted;
}

function replaceEditorStateJson(editor: LexicalEditor, editorStateJson: string) {
  const editorState = editor.parseEditorState(editorStateJson);
  editor.setEditorState(editorState, { tag: PROGRAMMATIC_UPDATE_TAG });
}

function resetEditor(editor: LexicalEditor) {
  replaceEditorText(editor, "");
}

function replaceEditorWithSkillMention(
  editor: LexicalEditor,
  skillName: string,
  markdown = `$${skillName}`,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append(
        $createPromptMentionNode({
          id: `prefill-skill:${skillName}`,
          category: "skills",
          // Before the entrance is filled skill node, Preserved in the nodes markdown still fixed `$slug`,
          // Caused as New Skill This input, even if theoretically has a complete translation content, will be silently lowered after entering the input box.
          // This is the original transmission markdown, and show directly frontmatter name, avoid UI Processing again skill The title.
          label: skillName,
          value: skillName,
          markdown,
        }),
        $createTextNode(trailingText),
      );
      root.append(paragraph);
      root.getLastChild()?.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function replaceEditorWithSlashCommandMention(
  editor: LexicalEditor,
  commandName: string,
  markdown = `/${commandName}`,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      root.clear();
      const paragraph = $createParagraphNode();
      paragraph.append(
        $createPromptMentionNode({
          id: `prefill-slash:${commandName}`,
          category: "commands",
          label: commandName,
          value: commandName,
          markdown,
        }),
        $createTextNode(trailingText),
      );
      root.append(paragraph);
      root.getLastChild()?.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function appendEditorFileMention(
  editor: LexicalEditor,
  label: string,
  value: string,
  markdown: string,
  data?: MentionItemData,
  trailingText = " ",
) {
  editor.update(
    () => {
      const root = $getRoot();
      const lastChild = root.getLastChild();
      const paragraph = $isParagraphNode(lastChild) ? lastChild : $createParagraphNode();
      if (!$isParagraphNode(lastChild)) {
        root.append(paragraph);
      }

      const currentText = paragraph.getTextContent();
      if (currentText.length > 0 && !/\s$/.test(currentText)) {
        paragraph.append($createTextNode(" "));
      }

      paragraph.append(
        $createPromptMentionNode({
          id: `dropped-file:${value}`,
          category: "files",
          label,
          value,
          markdown,
          data,
        }),
        $createTextNode(trailingText),
      );
      paragraph.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function appendEditorPlainText(editor: LexicalEditor, text: string) {
  editor.update(
    () => {
      const root = $getRoot();
      const lastChild = root.getLastChild();
      const paragraph = $isParagraphNode(lastChild) ? lastChild : $createParagraphNode();
      if (!$isParagraphNode(lastChild)) {
        root.append(paragraph);
      }

      const currentText = paragraph.getTextContent();
      if (currentText.length > 0 && !/\s$/.test(currentText)) {
        paragraph.append($createTextNode(" "));
      }

      paragraph.append($createTextNode(text));
      paragraph.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

function getPromptMentionIdAfterDomSelection(rootElement: HTMLElement): string | null {
  const selection = window.getSelection();
  if (!selection?.isCollapsed || !selection.anchorNode) {
    return null;
  }

  const anchorNode = selection.anchorNode;
  if (!rootElement.contains(anchorNode)) {
    return null;
  }

  if (anchorNode.nodeType === Node.ELEMENT_NODE) {
    const child = anchorNode.childNodes.item(selection.anchorOffset);
    return getPromptMentionIdFromBoundaryNode(child);
  }

  if (anchorNode.nodeType !== Node.TEXT_NODE) {
    return null;
  }

  if (selection.anchorOffset !== (anchorNode.textContent ?? "").length) {
    return null;
  }

  return getPromptMentionIdFromBoundaryNode(anchorNode.nextSibling);
}

function getPromptMentionIdFromBoundaryNode(node: Node | null): string | null {
  if (!(node instanceof HTMLElement) || !node.matches("[data-mention-id]")) {
    return null;
  }
  return node.dataset.mentionId ?? null;
}

function selectAfterPromptMentionById(mentionId: string): boolean {
  const mentionNode = $getRoot()
    .getAllTextNodes()
    .find(
      (node): node is PromptMentionNode =>
        $isPromptMentionNode(node) && node.getMention().id === mentionId,
    );
  if (!mentionNode) {
    return false;
  }

  const nextSibling = mentionNode.getNextSibling();
  if ($isTextNode(nextSibling)) {
    const text = nextSibling.getTextContent();
    const offset = /^\s/.test(text) ? Math.min(1, text.length) : 0;
    nextSibling.select(offset, offset);
    return true;
  }

  mentionNode.selectNext(0, 0);
  return true;
}

/**
 * Keyboard behavior plugins: Enter to send, Shift+Enter Change the way
 *
 * using COMMAND_PRIORITY_HIGH captured Enter to the key,
 * to stop Lexical The default paragraphs are inserted into behavior.
 */
function KeyboardPlugin({
  onSubmit,
  onModifiedSubmit,
  disabled,
  submitDisabled,
  allowSubmitWhenEmpty,
  enterSubmits,
}: {
  onSubmit: (text: string) => LexicalSubmitResult;
  onModifiedSubmit?: (text: string) => LexicalSubmitResult;
  disabled?: boolean;
  submitDisabled?: boolean;
  allowSubmitWhenEmpty?: boolean;
  enterSubmits: boolean;
}) {
  const [editor] = useLexicalComposerContext();
  // Activity field change layer: read in effect tables composer Order of Cut; ref Avoid listening to the key.
  const effectiveShortcutBindings = useEffectiveShortcutBindings();
  const multilineNeedsModifierRef = useRef(false);
  multilineNeedsModifierRef.current =
    useOptionalSettingsSnapshot()?.composerModEnterForMultiline === true;
  const composerEffectiveRef = useRef({
    composerSend: effectiveShortcutBindings.composerSend ?? [],
    composerInsertNewline: effectiveShortcutBindings.composerInsertNewline ?? [],
  });
  composerEffectiveRef.current = {
    composerSend: effectiveShortcutBindings.composerSend ?? [],
    composerInsertNewline: effectiveShortcutBindings.composerInsertNewline ?? [],
  };

  useEffect(() => {
    const unregisterEnter = editor.registerCommand(
      KEY_ENTER_COMMAND,
      (event: KeyboardEvent | null) => {
        if (!event) return false;

        if (disabled) {
          event.preventDefault();
          return true;
        }

        // IME In the combination (such as the Chinese entry law), not blocked
        if (event.isComposing) {
          return false;
        }

        const text = finalizeTemplateSlotText(editor, getEditorMarkdown(editor.getEditorState()));

        // Action field change link layer: User keyboard preferred to built-in default.
        // Change in fate → Release Lexical Sending the fate; sending the fate → Going to the prohibited branches equal to the main chain;
        // Untold → Fall to the bottom of the main chain (including reversed delivery) / Replacement combination / The door is prohibited).
        const composerEffective = composerEffectiveRef.current;
        const scopedAction = resolveComposerKeyAction(event, composerEffective);
        if (scopedAction === "newline") {
          return false;
        }
        if (shouldBareEnterInsertNewlineInMultilineDraft(event, multilineNeedsModifierRef.current, text)) {
          return false;
        }
        if (scopedAction === "send") {
          const modifiedScopedEnter = event.shiftKey || event.ctrlKey || event.metaKey;
          // The reversal transmission is opened with the reversal portrayal to the main chain ( Ctrl+Enter = The reverse delivery, Delivery is more specific than keyboard)
          if (!(modifiedScopedEnter && onModifiedSubmit)) {
            // Naked with the head chain Enter Equal price prohibition: No repair combination submitDisabled / The phone view enterSubmits;
            // The port is not forbidden (with the main chain) onModifiedSubmit The route is consistent).
            if (submitDisabled || (!modifiedScopedEnter && !enterSubmits)) {
              return false;
            }
            event.preventDefault();
            if (
              shouldSubmitLexicalEnter({
                allowSubmitWhenEmpty,
                enterSubmits: modifiedScopedEnter ? true : enterSubmits,
                text,
              })
            ) {
              const submitResult = onSubmit(text);
              if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
                resetEditor(editor);
              }
            }
            return true;
          }
        }

        // The main chain front check: composerSend Closed (not included naked) Enter)The time,
        // Naked Enter No longer send, release Lexical Changes to ("Ctrl+Enter The Party"The expected behavior after the change).
        if (
          !event.shiftKey &&
          !event.ctrlKey &&
          !event.metaKey &&
          shouldBareEnterFallThroughToNewline(composerEffective)
        ) {
          return false;
        }

        if (
          !submitDisabled &&
          onModifiedSubmit &&
          shouldSubmitLexicalModifiedEnter({
            allowSubmitWhenEmpty,
            ctrlKey: event.ctrlKey,
            metaKey: event.metaKey,
            modifiedEnterSubmits: true,
            shiftKey: event.shiftKey,
            text,
          })
        ) {
          event.preventDefault();
          const submitResult = onModifiedSubmit(text);
          if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
            resetEditor(editor);
          }
          return true;
        }

        // Shift+Enter, and when no reversal transmission is activated Ctrl/Meta+Enter Continue to change.
        if (event.shiftKey || event.ctrlKey || event.metaKey) {
          return false;
        }

        // When the current request is in the middle, the entrance box still allows to continue to edit the draft, but cannot be submitted again at this time.
        // Before the situation is directed disabled, Causes input and linking panels fail together; if only disappear disabled,
        // Enter Again, it will trigger submit and the draft. here is submitDisabled The time to Enter Return to Lexical Processing of shift.
        if (submitDisabled || !enterSubmits) {
          return false;
        }

        event.preventDefault();

        if (
          shouldSubmitLexicalEnter({
            allowSubmitWhenEmpty,
            enterSubmits,
            text,
          })
        ) {
          const submitResult = onSubmit(text);
          // The business level may refuse this submission and require the draft to remain in the input box.
          // Enter The keyboard layer cannot be unconditional reset, Otherwise, even if the business layer is not sent, the user input will be eaten.
          if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
            resetEditor(editor);
          }
        }
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const unregisterBackspace = editor.registerCommand(
      KEY_BACKSPACE_COMMAND,
      (event: KeyboardEvent | null) => {
        const selection = $getSelection();
        if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
          return false;
        }

        const anchor = selection.anchor;
        if (anchor.type !== "text") {
          return false;
        }

        const node = anchor.getNode();
        if (!$isTextNode(node)) {
          return false;
        }

        const text = node.getTextContent();
        if (anchor.offset !== 1 || text !== " ") {
          return false;
        }

        const previousSibling = node.getPreviousSibling();
        if (!$isPromptMentionNode(previousSibling) && !$isCitationNode(previousSibling)) {
          return false;
        }

        // When inserting a mention, a trailing space is automatically appended for continuing input.
        // Previously, Backspace removed only this space first, requiring a second press to delete the token.
        // When the cursor is directly behind the appended space, delete both the space and the mention token at once.
        event?.preventDefault();
        previousSibling.remove();
        node.remove();
        node.getParent()?.selectEnd();
        return true;
      },
      COMMAND_PRIORITY_HIGH,
    );

    const handleRootKeyDownCapture = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-citation-chip]")) return;
      if (
        disabled ||
        event.key !== "ArrowRight" ||
        !event.altKey ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.isComposing
      ) {
        return;
      }

      const rootElement = editor.getRootElement();
      if (!rootElement) {
        return;
      }

      const mentionId = getPromptMentionIdAfterDomSelection(rootElement);
      if (!mentionId) {
        return;
      }

      // macOS Option+ArrowRight It will be DOM The text makes the word level jump, before it will drop the light mark into it
      // mention token The internal file name text; the next entry Lexical sets token Replaced content is removed.
      // in token The left border is clear selection to move token The back side, keep mention The atomic editor.
      event.preventDefault();
      event.stopImmediatePropagation();
      editor.update(
        () => {
          selectAfterPromptMentionById(mentionId);
        },
        { tag: PROGRAMMATIC_UPDATE_TAG },
      );
    };

    // Handle non-Enter shortcut keys (e.g. F9, Ctrl+Enter depending on configured action).
    // KEY_ENTER_COMMAND handles regular Enter; non-Enter actions are captured and dispatched on the root keydown handler
    // so configured shortcuts are not lost to default browser behavior.
    const handleNonEnterScopedKeydown = (event: KeyboardEvent) => {
      if (event.target instanceof Element && event.target.closest("[data-citation-chip]")) return;
      if (disabled || event.repeat || event.isComposing || event.key === "Enter") {
        return;
      }
      const scopedAction = resolveComposerKeyAction(event, composerEffectiveRef.current);
      if (!scopedAction) {
        return;
      }
      if (scopedAction === "newline") {
        event.preventDefault();
        editor.update(() => {
          const selection = $getSelection();
          if ($isRangeSelection(selection)) {
            selection.insertLineBreak();
          }
        });
        return;
      }
      if (submitDisabled) {
        return;
      }
      event.preventDefault();
      const text = getEditorMarkdown(editor.getEditorState());
      if (shouldSubmitLexicalEnter({ allowSubmitWhenEmpty, enterSubmits: true, text })) {
        const submitResult = onSubmit(text);
        if (shouldResetLexicalEditorAfterSubmit(submitResult)) {
          resetEditor(editor);
        }
      }
    };

    const unregisterRootListener = editor.registerRootListener(
      (rootElement, previousRootElement) => {
        previousRootElement?.removeEventListener("keydown", handleRootKeyDownCapture, {
          capture: true,
        });
        rootElement?.addEventListener("keydown", handleRootKeyDownCapture, {
          capture: true,
        });
        previousRootElement?.removeEventListener("keydown", handleNonEnterScopedKeydown, {
          capture: true,
        });
        rootElement?.addEventListener("keydown", handleNonEnterScopedKeydown, {
          capture: true,
        });
      },
    );

    return () => {
      unregisterEnter();
      unregisterBackspace();
      unregisterRootListener();
      editor.getRootElement()?.removeEventListener("keydown", handleRootKeyDownCapture, {
        capture: true,
      });
      editor.getRootElement()?.removeEventListener("keydown", handleNonEnterScopedKeydown, {
        capture: true,
      });
    };
  }, [
    allowSubmitWhenEmpty,
    disabled,
    editor,
    enterSubmits,
    onModifiedSubmit,
    onSubmit,
    submitDisabled,
  ]);

  return null;
}

/**
 * Text Change Plugin
 *
 * Directly using Lexical's built-in OnChangePlugin can skip the very first typed character
 * when typing into an empty editor due to internal `prevEditorState.isEmpty()` checks,
 * causing parent component input state to fall out of sync with the send button.
 * Custom update listening ensures the first character properly synchronizes.
 */
export function TextContentPlugin({
  onChange,
  taskId,
}: {
  onChange?: (text: string) => void;
  taskId?: string | null;
}) {
  const [editor] = useLexicalComposerContext();
  // IME composition tracking: do not rely directly on editor.isComposing() because during
  // update listener synchronization, composition state can report inconsistently during CJK input.
  // Tracking compositionstart / compositionend events directly provides predictable state.
  const composingRef = useRef(false);

  useEffect(() => {
    const handleCompositionStart = () => {
      composingRef.current = true;
    };
    const handleCompositionEnd = () => {
      // compositionend fires right before the final update listener runs in the same tick.
      // Reset composingRef via queueMicrotask so the final composition submit is recognized
      // as part of the composition cycle and does not trigger premature input lag recording.
      queueMicrotask(() => {
        composingRef.current = false;
      });
    };

    // Root element may mount/unmount dynamically; register listeners via registerRootListener.
    return editor.registerRootListener((rootElement, previousRootElement) => {
      previousRootElement?.removeEventListener("compositionstart", handleCompositionStart);
      previousRootElement?.removeEventListener("compositionend", handleCompositionEnd);
      rootElement?.addEventListener("compositionstart", handleCompositionStart);
      rootElement?.addEventListener("compositionend", handleCompositionEnd);
    });
  }, [editor]);

  useEffect(() => {
    if (!onChange) {
      return;
    }

    return editor.registerUpdateListener(
      ({ dirtyElements, dirtyLeaves, editorState, prevEditorState }) => {
        if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
          return;
        }

        const nextText = getEditorMarkdown(editorState);
        const previousText = getEditorMarkdown(prevEditorState);
        if (nextText === previousText) {
          return;
        }

        onChange(nextText);
      },
    );
  }, [editor, onChange, taskId]);

  return null;
}

/** Editor can edit state control plugins */
function EditablePlugin({ editable }: { editable: boolean }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    editor.setEditable(editable);
  }, [editor, editable]);

  return null;
}

function E2ELexicalInputBridgePlugin({ inputTestId }: { inputTestId?: string }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (!inputTestId || typeof document === "undefined") {
      return;
    }

    const bridge = {
      focus: () => editor.focus(),
      getEditorState: () => editor.getEditorState(),
      getText: () => getEditorMarkdown(editor.getEditorState()),
      setText: (text: string) => replaceEditorText(editor, text),
      setTextWithPluginMentions: (text: string) =>
        replaceEditorTextWithPluginMentions(editor, text),
      setEditorStateJson: (editorStateJson: string) =>
        replaceEditorStateJson(editor, editorStateJson),
    };

    let attachedInput: HTMLElement | null = null;
    const detachBridge = (input: HTMLElement | null) => {
      if (
        input &&
        (input as { __orvletLexicalInputE2E?: typeof bridge }).__orvletLexicalInputE2E === bridge
      ) {
        delete (input as { __orvletLexicalInputE2E?: typeof bridge }).__orvletLexicalInputE2E;
      }
      input?.removeAttribute("data-e2e-lexical-bridge");
    };
    const attachBridge = (input: HTMLElement | null) => {
      if (attachedInput && attachedInput !== input) {
        detachBridge(attachedInput);
      }
      attachedInput = input;
      if (!input) {
        return;
      }

      // E2E Need to drive the truth Lexical state; Only change DOM contenteditable will surround editor update,
      // It is easy to mistake the text into the main input box, leading to the test conclusions and product behavior.
      Object.defineProperty(input, "__orvletLexicalInputE2E", {
        configurable: true,
        value: bridge,
      });
      input.setAttribute("data-e2e-lexical-bridge", "ready");
    };

    const resolveInput = (rootElement: HTMLElement | null) => {
      if (rootElement?.getAttribute("data-testid") === inputTestId) {
        return rootElement;
      }
      return document.querySelector<HTMLElement>(`[data-testid="${inputTestId}"]`);
    };

    let retryTimer: number | null = null;
    const tryAttachBridge = () => {
      const nextInput = resolveInput(editor.getRootElement());
      attachBridge(nextInput);
      if (nextInput && retryTimer !== null) {
        window.clearInterval(retryTimer);
        retryTimer = null;
      }
    };
    const unregisterRoot = editor.registerRootListener((rootElement, previousRootElement) => {
      if (previousRootElement !== rootElement) {
        detachBridge(previousRootElement);
      }
      // E2E bridge Only before effect Requests once DOM.
      // The Editor root If the plug-in is later charged or charged Lexical to be charged, bridge It will be permanently missing.
      attachBridge(resolveInput(rootElement));
    });

    tryAttachBridge();
    // edit in the scene ChatPromptEditor of initialValue to fill back, Lexical root to register,
    // React DOM The order of submission may be multiple. short round queries are only responsible for the test of filling bridge, Not engaged in product behavior.
    retryTimer = window.setInterval(tryAttachBridge, 100);

    return () => {
      unregisterRoot();
      if (retryTimer !== null) {
        window.clearInterval(retryTimer);
      }
      detachBridge(attachedInput);
    };
  }, [editor, inputTestId]);

  return null;
}

/** Up/Down arrow recall of earlier prompts while the input is empty (exported for tests). */
export function PromptHistoryPlugin({
  entries,
  disabled,
}: {
  entries: readonly string[];
  disabled?: boolean;
}) {
  const [editor] = useLexicalComposerContext();
  const historyIndexRef = useRef<number | null>(null);
  const applyingHistoryRef = useRef(false);

  useEffect(() => {
    if (historyIndexRef.current !== null && entries[historyIndexRef.current] === undefined) {
      historyIndexRef.current = null;
    }
  }, [entries]);

  useEffect(() => {
    return editor.registerUpdateListener(({ dirtyElements, dirtyLeaves, editorState }) => {
      if (dirtyElements.size === 0 && dirtyLeaves.size === 0) {
        return;
      }

      if (applyingHistoryRef.current) {
        applyingHistoryRef.current = false;
        return;
      }

      const currentIndex = historyIndexRef.current;
      if (currentIndex === null) {
        return;
      }

      if (entries[currentIndex] === undefined) {
        historyIndexRef.current = null;
        return;
      }

      if (getEditorMarkdown(editorState) !== entries[currentIndex]) {
        historyIndexRef.current = null;
      }
    });
  }, [editor, entries]);

  const applyHistoryEntry = useCallback(
    (nextIndex: number | null, nextValue: string) => {
      historyIndexRef.current = nextIndex;
      applyingHistoryRef.current = true;
      // Use the dedicated HISTORY_NAVIGATION_UPDATE_TAG rather than generic PROGRAMMATIC_UPDATE_TAG,
      // so SlashCommandPlugin can distinguish between history population and user typing a slash command,
      // preventing slash suggestions from popping up during history navigation and intercepting arrow keys.
      editor.update(
        () => {
          const root = $getRoot();
          root.clear();
          for (const line of nextValue.split("\n\n")) {
            const paragraph = $createParagraphNode();
            if (line) {
              paragraph.append($createTextNode(line));
            }
            root.append(paragraph);
          }
          root.getLastChild()?.selectEnd();
        },
        { tag: HISTORY_NAVIGATION_UPDATE_TAG },
      );
    },
    [editor],
  );

  const handleHistoryNavigation = useCallback(
    (direction: "up" | "down") => (event: KeyboardEvent | null) => {
      if (!event) return false;

      if (
        disabled ||
        event.shiftKey ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.isComposing
      ) {
        return false;
      }

      const text = getEditorMarkdown(editor.getEditorState());
      const currentIndex = historyIndexRef.current;

      // History navigation only intercepts the arrow keys when the input is empty or already in history browsing mode,
      // avoiding interfering with multiline cursor navigation.
      if (currentIndex === null && text.length > 0) {
        return false;
      }

      const result = navigatePromptHistory(entries, currentIndex, direction);
      if (!result.shouldHandle) {
        return false;
      }

      event.preventDefault();
      applyHistoryEntry(result.nextIndex, result.nextValue);
      return true;
    },
    [applyHistoryEntry, disabled, editor, entries],
  );

  useEffect(() => {
    const unregisterUp = editor.registerCommand(
      KEY_ARROW_UP_COMMAND,
      handleHistoryNavigation("up"),
      COMMAND_PRIORITY_HIGH,
    );
    const unregisterDown = editor.registerCommand(
      KEY_ARROW_DOWN_COMMAND,
      handleHistoryNavigation("down"),
      COMMAND_PRIORITY_HIGH,
    );

    return () => {
      unregisterUp();
      unregisterDown();
    };
  }, [editor, handleHistoryNavigation]);

  return null;
}

function isCollapsedSelectionAtEditorStart(): boolean {
  const selection = $getSelection();
  if (!$isRangeSelection(selection) || !selection.isCollapsed()) {
    return false;
  }

  const [startPoint] = selection.getStartEndPoints() ?? [];
  if (!startPoint || startPoint.offset !== 0) {
    return false;
  }

  const root = $getRoot();
  const startNode = startPoint.getNode();
  if (startPoint.type === "text") {
    const firstTextNode = root.getAllTextNodes()[0] ?? null;
    return firstTextNode?.is(startNode) ?? root.getTextContentSize() === 0;
  }

  if (startNode.is(root)) {
    return true;
  }

  const firstDescendant = root.getFirstDescendant();
  return firstDescendant?.is(startNode) ?? root.getTextContentSize() === 0;
}

function LeadingChineseSlashAliasPlugin({ disabled }: { disabled?: boolean }) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (disabled) {
      return;
    }

    const handleBeforeInput = (event: InputEvent) => {
      let shouldNormalize = false;
      editor.getEditorState().read(() => {
        shouldNormalize = shouldNormalizeLeadingChineseSlashAliasInput({
          data: event.data,
          inputType: event.inputType,
          isAtEditorStart: isCollapsedSelectionAtEditorStart(),
          isComposing: event.isComposing,
        });
      });

      if (!shouldNormalize) {
        return;
      }

      // Under the Chinese entrance law, the user is the first to play in the entrance box `/` When the command is made,
      // It may actually enter the number `, `. Here only stops the real hand loss and the full-length starts
      // Directly to the standard `/`, Avoid the spread of the tune slash command Another set of corresponding grammatics.
      event.preventDefault();
      editor.update(
        () => {
          if (!isCollapsedSelectionAtEditorStart()) {
            return;
          }

          const selection = $getSelection();
          if (!$isRangeSelection(selection)) {
            return;
          }

          selection.insertText(STANDARD_SLASH_TRIGGER);
        },
        { tag: PROGRAMMATIC_UPDATE_TAG },
      );
    };

    return editor.registerRootListener((rootElement, previousRootElement) => {
      previousRootElement?.removeEventListener("beforeinput", handleBeforeInput as EventListener);
      rootElement?.addEventListener("beforeinput", handleBeforeInput as EventListener);
    });
  }, [disabled, editor]);

  return null;
}

function PasteCapturePlugin({
  disabled,
  onPaste,
}: {
  disabled?: boolean;
  onPaste?: (event: ChatComposerPasteEvent) => void;
}) {
  const [editor] = useLexicalComposerContext();

  useEffect(() => {
    if (!onPaste) {
      return;
    }

    const handlePaste = (event: ClipboardEvent) => {
      if (disabled || (event.target instanceof Element && event.target.closest("[data-citation-comment-input]"))) {
        return;
      }

      const wasDefaultPrevented = event.defaultPrevented;
      onPaste(event);
      if (event.defaultPrevented && !wasDefaultPrevented) {
        // After large text has been converted into an attachment, prevent Lexical's subsequent paste command,
        // avoiding duplicate content where both the attachment and the raw text are inserted.
        event.stopImmediatePropagation();
      }
    };

    return editor.registerRootListener((rootElement, previousRootElement) => {
      previousRootElement?.removeEventListener("paste", handlePaste, {
        capture: true,
      });
      rootElement?.addEventListener("paste", handlePaste, { capture: true });
    });
  }, [disabled, editor, onPaste]);

  return null;
}

/** Exposure focus / clear / getText to the outside */
function insertEditorMention(
  editor: LexicalEditor,
  mention: ComposerMentionPrefill,
  selectionState?: EditorState,
  requireCapturedSelection = false,
) {
  const selection = selectionState?.read(() => $getSelection()?.clone() ?? null);
  editor.update(
    () => {
      if (requireCapturedSelection && !selection) $getRoot().selectEnd();
      // After the focus is reached Lexical The electoral zone will be lost, restore the light mark before the menu is opened, and avoid covering the whole draft.
      // The draft may be replaced while the menu is opened; the old nodes cannot be restored when the selected zone is not present, otherwise Lexical It will be wrong.
      if ($isRangeSelection(selection)) {
        if ($getNodeByKey(selection.anchor.key) && $getNodeByKey(selection.focus.key)) {
          $setSelection(selection);
        } else {
          $getRoot().selectEnd();
        }
      }
      let target = $getSelection();
      if (!$isRangeSelection(target)) target = $getRoot().selectEnd();
      const trailing = $createTextNode(" ");
      target.insertNodes([$createPromptMentionNode(mention), trailing]);
      trailing.selectEnd();
    },
    { tag: PROGRAMMATIC_UPDATE_TAG },
  );
}

export function EditorApiPlugin({
  editorApiRef,
  citationScope,
}: {
  editorApiRef?: React.MutableRefObject<LexicalChatInputHandle | null>;
  citationScope: string;
}) {
  const [editor] = useLexicalComposerContext();
  const caretScopeRef = useRef(citationScope);
  const citationCaretRef = useRef<{ state: EditorState; scope: string; markdown: string } | undefined>(undefined);
  if (caretScopeRef.current !== citationScope) citationCaretRef.current = undefined;
  caretScopeRef.current = citationScope;

  useEffect(() => editor.registerUpdateListener(({ editorState, dirtyElements, dirtyLeaves }) => {
    const hasRange = editorState.read(() => $isRangeSelection($getSelection()));
    if (hasRange) citationCaretRef.current = { state: editorState, scope: caretScopeRef.current, markdown: getEditorMarkdown(editorState) };
    else if (dirtyElements.size || dirtyLeaves.size) citationCaretRef.current = undefined;
  }), [editor]);

  useEffect(() => {
    if (!editorApiRef) {
      return;
    }

    editorApiRef.current = {
      clear: () => resetEditor(editor),
      focus: () => editor.focus(),
      getEditorState: () => editor.getEditorState(),
      getMarkdown: () => getEditorMarkdown(editor.getEditorState()),
      getSubmitMarkdown: () =>
        finalizeTemplateSlotText(editor, getEditorMarkdown(editor.getEditorState())),
      getText: () => getEditorMarkdown(editor.getEditorState()),
      appendText: (text: string) => appendEditorPlainText(editor, text),
      appendFileMention: (
        label: string,
        value: string,
        markdown: string,
        data?: MentionItemData,
        trailingText = " ",
      ) => appendEditorFileMention(editor, label, value, markdown, data, trailingText),
      insertMention: (mention, selectionState) => {
        const caret = citationCaretRef.current;
        const isCitation = parseCiteChipId(mention.id) !== null;
        const citationSelection = isCitation && caret?.scope === caretScopeRef.current && caret.markdown === getEditorMarkdown(editor.getEditorState())
          ? caret.state : undefined;
        insertEditorMention(editor, mention, selectionState ?? citationSelection, isCitation && !selectionState);
      },
      settleMention: (id, settlement) => {
        editor.update(() => {
          for (const node of $getRoot().getAllTextNodes()) {
            if ($isPromptMentionNode(node) && node.__mentionId === id) {
              node.settlePending(settlement);
            }
          }
        }, { tag: PROGRAMMATIC_UPDATE_TAG });
      },
      prependMentionIfMissing: (mention) => prependEditorMentionIfMissing(editor, mention),
      setMention: (mention, trailingText) =>
        replaceEditorWithMention(editor, mention, trailingText),
      setText: (text: string) => replaceEditorText(editor, text),
      setTextWithPluginMentions: (text: string) =>
        replaceEditorTextWithPluginMentions(editor, text),
      setEditorStateJson: (editorStateJson: string) =>
        replaceEditorStateJson(editor, editorStateJson),
      setSkillMention: (skillName: string, markdown = `$${skillName}`, trailingText = " ") =>
        replaceEditorWithSkillMention(editor, skillName, markdown, trailingText),
      setSlashCommandMention: (
        commandName: string,
        markdown = `/${commandName}`,
        trailingText = " ",
      ) => replaceEditorWithSlashCommandMention(editor, commandName, markdown, trailingText),
      getLexicalEditor: () => editor,
    };

    return () => {
      editorApiRef.current = null;
    };
  }, [editor, editorApiRef]);

  return null;
}

interface LexicalChatInputProps extends PromptClipboardCallbacks {
  placeholder?: string;
  disabled?: boolean;
  submitDisabled?: boolean;
  allowSubmitWhenEmpty?: boolean;
  enterSubmits?: boolean;
  onSubmit: (text: string) => LexicalSubmitResult;
  onModifiedSubmit?: (text: string) => LexicalSubmitResult;
  onChange?: (text: string) => void;
  onFocus?: () => void;
  triggerPanelContainer?: HTMLElement | null;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  taskId: string | null;
  /** Only influence Skill Reference directory; the draft can be used prewarm Session runtime. */
  skillCatalogSessionId?: string | null;
  inputTestId?: string;
  editorApiRef?: React.MutableRefObject<LexicalChatInputHandle | null>;
  promptHistory?: readonly string[];
  compactPlaceholder?: boolean;
  onWhiteboardMentionSelected?: (boardId: string) => void | Promise<void>;
  onPaste?: (event: ChatComposerPasteEvent) => void;
  /** Cleared draft, history search, rich paste and ghost text (specs/composer-v508-draft-history-quote-paste.md). */
  v508?: ComposerV508Extensions;
  excludedSlashCommandNames?: readonly string[];
  /** App Local layer sliding command (such as `/side`), Election is implemented UI Acts and not sent. */
  appSlashCommands?: readonly AppSlashCommand[];
  /** The task binding's announced external-agent commands (row 3096), read from the snapshot. */
  externalAgent?: import("@/external-agents/externalAgentComposerCatalog.js").ExternalAgentComposerCatalog;
  /** mention (@/#)Panel is open. v4 The data page is clearly closed when not ready, and the entrance is retained. */
  enableMentionPanel?: boolean;
  /** The model the composer will send to; its tokenizer counts file mentions when it is the local model (row 2781). */
  selectedModelId?: string;
  /** Workspace model selection view for `@model` per-message mentions. */
  modelSelectionView?: import("@orvlet/services").ModelSelectionView | null;
  /** Called when the user selects a `@model` mention. */
  onModelOverrideSelected?: (override: import("@/v4/composer/modelMentionOverride.js").ComposerModelOverride) => void;
  /** Called when the user selects a `@side-chat` mention (ask-first: inserts chip only). */
  onSideChatReferenceSelected?: (reference: import("@/lib/sideChatReference.js").SideChatReferenceAttachment) => void;
  /** Called when the user selects an open browser tab mention (attaches title + URL chip only). */
  onBrowserTabSelected?: (tab: import("@/mentions/userBrowserMentions.js").UserBrowserTabMention) => void;
}

const EDITOR_THEME = {
  paragraph: "m-0",
};

export function LexicalChatInput({
  placeholder,
  disabled = false,
  submitDisabled = false,
  allowSubmitWhenEmpty = false,
  enterSubmits = true,
  onSubmit,
  onModifiedSubmit,
  onChange,
  onFocus,
  triggerPanelContainer,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  taskId,
  skillCatalogSessionId,
  inputTestId,
  editorApiRef,
  promptHistory = [],
  compactPlaceholder = false,
  onWhiteboardMentionSelected,
  onPaste,
  v508,
  excludedSlashCommandNames,
  appSlashCommands,
  externalAgent,
  enableMentionPanel = true,
  selectedModelId,
  modelSelectionView,
  onModelOverrideSelected,
  onSideChatReferenceSelected,
  onBrowserTabSelected,
  onBuildCopySnapshot,
  onPasteSnapshot,
}: LexicalChatInputProps) {
  const inputMountedAtRef = useRef(Date.now());
  const lastReadyLogKeyRef = useRef<string | null>(null);
  const activeTaskProvider = useChatViewActiveTaskProvider(
    taskId,
    workspacePath,
    workspaceIdentity,
  );
  useEffect(() => {
    const readyLogKey = [
      workspaceIdentity ?? workspacePath,
      taskId ?? "draft",
      activeTaskProvider,
      triggerPanelContainer ? "trigger-ready" : "trigger-missing",
    ].join("|");
    if (lastReadyLogKeyRef.current === readyLogKey) {
      return;
    }
    lastReadyLogKeyRef.current = readyLogKey;

    let frameId: number | null = null;
    const logReady = () => {
      logger.info("[LexicalChatInput] The entry editor is finished", {
        durationMs: Date.now() - inputMountedAtRef.current,
        activeTaskProvider,
        disabled,
        hasPromptHistory: promptHistory.length > 0,
        submitDisabled,
        taskId,
        triggerPanelReady: Boolean(triggerPanelContainer),
        workspaceIdentity: workspaceIdentity ?? null,
        workspacePath,
      });
    };

    // Lexical The editor is initialized slash/mention plugin and external portal Divided into different components.
    // The next browsers will be able to get a bit more and composer shell The first, toolbar portal ready to match.
    if (typeof requestAnimationFrame === "function") {
      frameId = requestAnimationFrame(logReady);
    } else {
      logReady();
    }

    return () => {
      if (frameId !== null) {
        cancelAnimationFrame(frameId);
      }
    };
  }, [
    activeTaskProvider,
    disabled,
    promptHistory.length,
    submitDisabled,
    taskId,
    triggerPanelContainer,
    workspaceIdentity,
    workspacePath,
  ]);
  const handleSubmit = useCallback(
    (text: string) => {
      const submitResult = onSubmit(text);
      requestAnimationFrame(() => {
        editorApiRef?.current?.focus();
      });
      return submitResult;
    },
    [editorApiRef, onSubmit],
  );
  // Lexical of ContentEditable props It is a common type,
  // aria-placeholder Once they appear, they ask placeholder They exist at the same time.
  // Write 3 dollars directly JSX, TypeScript When the two branches are combined, the group of connective boundaries are not properly retained, resulting in a lack of errors placeholder.
  const { intl } = useOrvletIntl();
  // Ghost text (row 1664) takes the placeholder's place while it is shown.
  const contentEditableProps: React.ComponentProps<typeof ContentEditable> = placeholder && !v508?.ghostSuggestion
    ? {
        "aria-placeholder": placeholder,
        placeholder: (
          <div
            className={`pointer-events-none absolute left-0 top-0 ${compactPlaceholder ? "line-clamp-2" : ""} text-ui-base leading-5 text-foreground-subtlest`}
          >
            {placeholder}
          </div>
        ),
      }
    : {
        placeholder: null,
      };

  const contentEditable = (
    <ContentEditable
      // The placeholder is not an accessible name; screen readers need a label for the text field.
      aria-label={intl.formatMessage({ id: "a11y.composer.label" })}
      aria-multiline={true}
      // mention node Use a fixed high line inline-flex chip, Ordinary text if the browser is inherited normal line-height,
      // in token After entering the text will be different line box Basic line of calculation; here the clear receipt of the original line is high.
      className="min-h-[var(--composer-min-h,2.5rem)] max-h-[var(--composer-max-h,10rem)] overflow-y-auto text-ui-base leading-5 text-foreground outline-none"
      data-testid={inputTestId}
      onFocus={onFocus}
      {...contentEditableProps}
    />
  );

  const initialConfig = useMemo(
    () => ({
      namespace: "ChatInput",
      theme: EDITOR_THEME,
      nodes: [PromptMentionNode, CitationNode],
      // LexicalComposer initialConfig: memoize to avoid recreating the configuration object on each render,
      // which would cause unnecessary composer re-initializations when unrelated state changes.
      onError: (error: Error) => {
        logger.error("[LexicalChatInput] editor error:", error);
      },
    }),
    [],
  );

  return (
    <div className="relative flex-1">
      <CitationScopeContext.Provider value={citationEditorScope({ workspacePath, workspaceIdentity, taskId, remoteSessionId })}>
      <LexicalComposer initialConfig={initialConfig}>
        <div className="relative">
          <PlainTextPlugin contentEditable={contentEditable} ErrorBoundary={LexicalErrorBoundary} />
          <HistoryPlugin />
          <PlainTextComposerPlugin />
          <MarkdownEditingPlugin disabled={disabled} />
          <MarkdownStylingPlugin disabled={disabled} />
          <EmojiShortcodePlugin disabled={disabled} />
          <PromptClipboardPlugin
            onBuildCopySnapshot={onBuildCopySnapshot}
            onPasteSnapshot={onPasteSnapshot}
          />
          <CiteCommentPlugin />
          <TextContentPlugin onChange={onChange} taskId={taskId} />
          <KeyboardPlugin
            onSubmit={handleSubmit}
            onModifiedSubmit={onModifiedSubmit}
            disabled={disabled}
            submitDisabled={submitDisabled}
            allowSubmitWhenEmpty={allowSubmitWhenEmpty}
            enterSubmits={enterSubmits}
          />
          <PromptHistoryPlugin entries={promptHistory} disabled={disabled} />
          <EditablePlugin editable={!disabled} />
          <E2ELexicalInputBridgePlugin inputTestId={inputTestId} />
          <EditorApiPlugin editorApiRef={editorApiRef} citationScope={citationEditorScope({ workspacePath, workspaceIdentity, taskId, remoteSessionId })} />
          <LeadingChineseSlashAliasPlugin disabled={disabled} />
          <PasteCapturePlugin disabled={disabled} onPaste={onPaste} />
          {v508 ? <ComposerV508Plugins extensions={v508} disabled={disabled} /> : null}
          <ShellCommandHintPlugin />
          {enableMentionPanel ? <FileMentionModePlugin selectedModelId={selectedModelId} /> : null}
          <TemplateSlotsPlugin disabled={disabled} />
        </div>
        <SlashCommandPlugin
          workspacePath={workspacePath}
          workspaceIdentity={workspaceIdentity}
          sessionId={skillCatalogSessionId ?? taskId}
          provider={activeTaskProvider}
          container={triggerPanelContainer}
          disabled={disabled}
          excludedCommandNames={excludedSlashCommandNames}
          appCommands={appSlashCommands}
          externalAgent={externalAgent}
        />
        {enableMentionPanel ? (
          <MentionPlugin
            workspacePath={workspacePath}
            workspaceIdentity={workspaceIdentity}
            sessionId={skillCatalogSessionId ?? taskId}
            provider={activeTaskProvider}
            container={triggerPanelContainer}
            disabled={disabled}
            onWhiteboardMentionSelected={onWhiteboardMentionSelected}
            modelSelectionView={modelSelectionView}
            onModelOverrideSelected={onModelOverrideSelected}
            onSideChatReferenceSelected={onSideChatReferenceSelected}
            onBrowserTabSelected={onBrowserTabSelected}
            externalAgent={externalAgent}
          />
        ) : null}
      </LexicalComposer>
      </CitationScopeContext.Provider>
    </div>
  );
}

/** Simple error limit */
function LexicalErrorBoundary({ children }: { children: React.ReactNode }) {
  return <>{children}</>;
}
