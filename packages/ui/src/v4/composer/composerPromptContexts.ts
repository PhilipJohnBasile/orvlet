import {
  buildCodeCommentCopyMarkdown,
  buildPromptWithCodeComments,
  parsePromptCodeComments,
  type CodeCommentComposerAttachment,
} from "@/lib/codeCommentContext.js";
import {
  buildPromptWithConversationSelections,
  parsePromptConversationSelections,
  type ConversationSelectionDisplayReference,
} from "@/lib/conversationSelectionReference.js";
import {
  buildPromptWithWebElementContexts,
  buildWebElementCopyMarkdown,
  parsePromptWebElementContexts,
  type WebElementContextComposerAttachment,
} from "@/lib/webElementContext.js";
import {
  buildPromptWithPptxElementReferences,
  parsePromptPptxElementReferences,
  type PptxElementReference,
} from "@/lib/pptxElementReference.js";
import {
  buildPromptWithTerminalSelections,
  buildTerminalSelectionMarkdown,
  parsePromptTerminalSelections,
  type TerminalSelectionComposerAttachment,
} from "@/lib/terminalSelectionContext.js";
import {
  buildAppWindowContextCopyMarkdown,
  buildPromptWithAppWindowContexts,
  parsePromptAppWindowContexts,
  type AppWindowContextComposerAttachment,
} from "@/lib/appWindowContext.js";
import {
  buildPromptWithQuoteReplies,
  buildQuoteReplyCopyMarkdown,
  parsePromptQuoteReplies,
  type QuoteReplyAttachment,
} from "@/lib/quoteReplyContext.js";
import {
  buildPromptWithSideChatReferences,
  buildSideChatReferenceCopyMarkdown,
  parsePromptSideChatReferences,
  type SideChatReferenceAttachment,
} from "@/lib/sideChatReference.js";

export interface ComposerPromptContexts {
  codeComments: readonly CodeCommentComposerAttachment[];
  conversationSelections: readonly ConversationSelectionDisplayReference[];
  webElements: readonly WebElementContextComposerAttachment[];
  pptxElements: readonly PptxElementReference[];
  terminalSelections?: readonly TerminalSelectionComposerAttachment[];
  /** Row 3151 (specs/appshots.md): accessibility text captured with an Appshot. */
  appWindowContexts?: readonly AppWindowContextComposerAttachment[];
  /** Hover Reply inset quote cards (specs/composer-and-thread-ergonomics.md). */
  quoteReplies?: readonly QuoteReplyAttachment[];
  /** Ask-first `@side-chat` reference chips (specs/composer-and-thread-ergonomics.md). */
  sideChatReferences?: readonly SideChatReferenceAttachment[];
}

export function countComposerPromptContexts(contexts: {
  codeComments: readonly unknown[];
  conversationSelections: readonly unknown[];
  webElements: readonly unknown[];
  pptxElements: readonly unknown[];
  terminalSelections?: readonly unknown[];
  appWindowContexts?: readonly unknown[];
  quoteReplies?: readonly unknown[];
  sideChatReferences?: readonly unknown[];
}) {
  return (
    contexts.codeComments.length +
    contexts.conversationSelections.length +
    contexts.webElements.length +
    contexts.pptxElements.length +
    (contexts.terminalSelections?.length ?? 0) +
    (contexts.appWindowContexts?.length ?? 0) +
    (contexts.quoteReplies?.length ?? 0) +
    (contexts.sideChatReferences?.length ?? 0)
  );
}

/**
 * Context parsers recognize blocks at the prompt tail, so serialization and parsing order must be strictly inverted.
 */
export function serializeComposerPromptContexts(
  text: string,
  contexts: ComposerPromptContexts,
): string {
  const withSelections = buildPromptWithConversationSelections(
    text,
    contexts.conversationSelections,
  );
  const withCodeComments = buildPromptWithCodeComments(withSelections, contexts.codeComments);
  const withWebElements = buildPromptWithWebElementContexts(withCodeComments, contexts.webElements);
  const withPptx = buildPromptWithPptxElementReferences(withWebElements, contexts.pptxElements);
  const withTerminal = buildPromptWithTerminalSelections(withPptx, contexts.terminalSelections ?? []);
  const withAppWindow = buildPromptWithAppWindowContexts(withTerminal, contexts.appWindowContexts ?? []);
  const withQuotes = buildPromptWithQuoteReplies(withAppWindow, contexts.quoteReplies ?? []);
  return buildPromptWithSideChatReferences(withQuotes, contexts.sideChatReferences ?? []);
}

/**
 * The Markdown a copied user message uses: its visible text, then each inline context as Markdown a
 * person can paste elsewhere (row 3139: links, quoted payloads, comments; never prompt markup or the
 * model-facing instruction lines). Conversation-selection and PPTX references keep their serialized
 * form, which is already reader-facing Markdown.
 */
export function buildUserMessageCopyMarkdown(
  text: string,
  contexts: ComposerPromptContexts,
): string {
  const terminalSelections = contexts.terminalSelections ?? [];
  const appWindowContexts = contexts.appWindowContexts ?? [];
  const quoteReplies = contexts.quoteReplies ?? [];
  const sideChatReferences = contexts.sideChatReferences ?? [];
  const withSelectionsAndPptx = serializeComposerPromptContexts(text, {
    codeComments: [],
    conversationSelections: contexts.conversationSelections,
    webElements: [],
    pptxElements: contexts.pptxElements,
    terminalSelections: [],
    appWindowContexts: [],
    quoteReplies: [],
    sideChatReferences: [],
  });
  return [
    withSelectionsAndPptx,
    ...contexts.codeComments.map((comment) => buildCodeCommentCopyMarkdown(comment)),
    ...contexts.webElements.map((element) => buildWebElementCopyMarkdown(element)),
    ...terminalSelections.map((selection) => buildTerminalSelectionMarkdown(selection)),
    ...appWindowContexts.map((context) => buildAppWindowContextCopyMarkdown(context)),
    ...quoteReplies.map((quote) => buildQuoteReplyCopyMarkdown(quote)),
    ...sideChatReferences.map((ref) => buildSideChatReferenceCopyMarkdown(ref)),
  ]
    .filter((part) => part.trim().length > 0)
    .join("\n\n")
    .trim();
}

export function parseComposerPromptContexts(
  content: string,
  workspace: { workspacePath: string; workspaceIdentity?: string },
): {
  visibleContent: string;
  codeComments: CodeCommentComposerAttachment[];
  conversationSelections: readonly ConversationSelectionDisplayReference[];
  webElements: WebElementContextComposerAttachment[];
  pptxElements: PptxElementReference[];
  terminalSelections: TerminalSelectionComposerAttachment[];
  appWindowContexts: AppWindowContextComposerAttachment[];
  quoteReplies: QuoteReplyAttachment[];
  sideChatReferences: SideChatReferenceAttachment[];
} {
  // The categories nest in the order serializeComposerPromptContexts appended them, so parsing
  // unwinds in the strict reverse order: side-chat refs and quotes were appended last.
  const workspaceKey = workspace.workspaceIdentity?.trim() || workspace.workspacePath;
  const sideChats = parsePromptSideChatReferences(content, workspace);
  const quotes = parsePromptQuoteReplies(sideChats.visibleContent, workspaceKey);
  const appWindow = parsePromptAppWindowContexts(quotes.visibleContent);
  const terminal = parsePromptTerminalSelections(appWindow.visibleContent);
  const pptx = parsePromptPptxElementReferences(terminal.visibleContent);
  const web = parsePromptWebElementContexts(pptx.visibleContent, workspace);
  const code = parsePromptCodeComments(web.visibleContent, workspace);
  const selections = parsePromptConversationSelections(code.visibleContent);
  return {
    visibleContent: selections.visibleContent,
    codeComments: code.codeCommentAttachments,
    conversationSelections: selections.references,
    webElements: web.webElementContexts,
    pptxElements: pptx.pptxElementReferences,
    terminalSelections: terminal.terminalSelections,
    appWindowContexts: appWindow.appWindowContexts,
    quoteReplies: quotes.quoteReplies,
    sideChatReferences: sideChats.sideChatReferences,
  };
}
