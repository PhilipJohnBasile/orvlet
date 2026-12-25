import {
  $applyNodeReplacement,
  type EditorConfig,
  type LexicalNode,
  type NodeKey,
  type SerializedTextNode,
  TextNode,
} from "lexical";
import { resolveFileDisplayDescriptor } from "@/lib/fileDisplay.js";
import {
  getPromptMentionVariantClassName,
  PROMPT_MENTION_BASE_CLASS_NAME,
} from "@/mentions/mentionChip.js";
import { buildFileMentionMarkdown } from "@/mentions/mentionMarkdown.js";
import { summaryMarkdownText } from "@orvlet/shared/file-mention-local";
import { normalizeFileMentionMode, type FileMentionMode } from "@orvlet/shared/file-mention-mode";
import { normalizePromptMentionDisplayLabel } from "@/mentions/promptMentionLabel.js";
import type { MentionCategory, MentionItemData } from "@/mentions/mentionTypes.js";
import { decoratePromptMention } from "@/mentions/nodes/promptMentionDecoration.js";
export * from "@/mentions/nodes/mentionIconDom.js";

function displayLabel(payload: PromptMentionPayload): string {
  const label = normalizePromptMentionDisplayLabel(payload.category, payload.label, payload.value);
  return payload.category === "files"
    ? resolveFileDisplayDescriptor(
        payload.data?.path ?? payload.data?.relativePath ?? payload.value,
      ).fileName || label
    : label;
}

export interface PromptMentionPayload {
  id: string;
  category: MentionCategory;
  label: string;
  value: string;
  markdown: string;
  description?: string;
  data?: MentionItemData;
  /** Row 3139: the payload has not settled yet (title re-fetch pending or unavailable) — the chip shows a dashed outline. */
  pending?: boolean;
}

/** Row 3139: the dashed look of a chip whose payload is still pending or could not be re-fetched. */
export const PROMPT_MENTION_PENDING_CLASS_NAME = "border border-dashed border-foreground/40 rounded-sm";

type SerializedPromptMentionNode = SerializedTextNode & {
  category: MentionCategory;
  data?: MentionItemData;
  description?: string;
  mentionId: string;
  markdown: string;
  pending?: boolean;
  type: "prompt-mention";
  value: string;
  version: 1;
};

export class PromptMentionNode extends TextNode {
  __category: MentionCategory;
  __data?: MentionItemData;
  __description: string;
  __markdown: string;
  __mentionId: string;
  __value: string;
  /** Row 3139: dashed outline while the payload is pending or unavailable (cut/paste and stash keep it). */
  __pending = false;
  /** Presentation only; JSON keeps the original label in its existing text field. */
  __label: string;
  __plainText = false;

  static getType(): string {
    return "prompt-mention";
  }

  static clone(node: PromptMentionNode): PromptMentionNode {
    return new PromptMentionNode(
      {
        id: node.__mentionId,
        category: node.__category,
        label: node.__label,
        value: node.__value,
        markdown: node.__markdown,
        description: node.__description,
        data: node.__data,
        pending: node.__pending,
      },
      node.__key,
    );
  }

  afterCloneFrom(previous: this): void {
    super.afterCloneFrom(previous);
    this.__label = previous.__label;
    this.__plainText = previous.__plainText;
    this.__pending = previous.__pending;
  }

  static importJSON(serializedNode: SerializedPromptMentionNode): PromptMentionNode {
    const node = $createPromptMentionNode({
      id: serializedNode.mentionId,
      category: serializedNode.category,
      label: serializedNode.text,
      value: serializedNode.value,
      markdown: serializedNode.markdown,
      description: serializedNode.description,
      data: serializedNode.data,
      pending: serializedNode.pending,
    });
    node.setFormat(serializedNode.format);
    node.setDetail(serializedNode.detail);
    node.setMode(serializedNode.mode);
    node.setStyle(serializedNode.style);
    return node;
  }

  constructor(payload: PromptMentionPayload, key?: NodeKey) {
    super(displayLabel(payload), key);
    this.__label = displayLabel(payload);
    this.__mentionId = payload.id;
    this.__category = payload.category;
    this.__value = payload.value;
    this.__markdown = payload.markdown;
    this.__description = payload.description ?? "";
    this.__data = payload.data;
    this.__pending = payload.pending ?? false;
  }

  private chipClassName(): string {
    const base = `prompt-mention ${PROMPT_MENTION_BASE_CLASS_NAME} ${getPromptMentionVariantClassName(this.__category)}`;
    return this.__pending ? `${base} ${PROMPT_MENTION_PENDING_CLASS_NAME}` : base;
  }

  createDOM(config: EditorConfig): HTMLElement {
    const dom = super.createDOM(config);
    dom.className = this.__plainText ? "" : this.chipClassName();
    dom.setAttribute("data-mention-presentation", this.__plainText ? "plain" : "decorated");
    dom.setAttribute("data-mention-category", this.__category);
    dom.setAttribute("data-mention-id", this.__mentionId);
    if (this.__pending) dom.setAttribute("data-mention-pending", "true");
    dom.setAttribute("spellcheck", "false");
    // The root: TextNode of firstChild The chain must be directed to the display of the text and cannot be cut off by the icon.
    // retain super Text created DOM, The symbol is only as not participating in the electoral zone CSS and decorate.
    if (!this.__plainText) decoratePromptMention(dom, this.__category, this.__value, this.__data);
    return dom;
  }

  updateDOM(prevNode: PromptMentionNode, dom: HTMLElement, config: EditorConfig): boolean {
    if (prevNode.__plainText !== this.__plainText) return true;
    const shouldUpdate = super.updateDOM(prevNode as this, dom, config);
    if (this.__plainText) return shouldUpdate;
    if (prevNode.__category !== this.__category) {
      dom.className = this.__plainText ? "" : this.chipClassName();
      dom.setAttribute("data-mention-category", this.__category);
    } else if (prevNode.__pending !== this.__pending) {
      dom.className = this.__plainText ? "" : this.chipClassName();
      if (this.__pending) dom.setAttribute("data-mention-pending", "true");
      else dom.removeAttribute("data-mention-pending");
    }

    if (prevNode.__mentionId !== this.__mentionId) {
      dom.setAttribute("data-mention-id", this.__mentionId);
    }

    if (
      prevNode.__text !== this.__text ||
      prevNode.__category !== this.__category ||
      prevNode.__value !== this.__value ||
      prevNode.__data?.path !== this.__data?.path ||
      prevNode.__data?.relativePath !== this.__data?.relativePath ||
      prevNode.__data?.kind !== this.__data?.kind ||
      prevNode.__data?.scope !== this.__data?.scope ||
      prevNode.__data?.icon !== this.__data?.icon
    ) {
      decoratePromptMention(dom, this.__category, this.__value, this.__data);
    }

    return shouldUpdate;
  }

  exportJSON(): SerializedPromptMentionNode {
    return {
      ...super.exportJSON(),
      text: this.getLatest().__label,
      type: "prompt-mention",
      version: 1,
      mentionId: this.__mentionId,
      category: this.__category,
      value: this.__value,
      markdown: this.__markdown,
      description: this.__description,
      data: this.__data,
      ...(this.getLatest().__pending ? { pending: true } : {}),
    };
  }

  getMarkdown(): string {
    // The Editor offset must be used the display text; canonical Only for sending and cutting panels.
    return this.getLatest().__markdown;
  }

  isPlainText(): boolean {
    return this.getLatest().__plainText;
  }

  setPlainText(plain: boolean): this {
    const current = this.getLatest();
    if (current.__plainText === plain) return this;
    const writable = this.getWritable();
    writable.__plainText = plain;
    return writable.setTextContent(plain ? current.__markdown : current.__label);
  }

  isTextEntity(): true {
    return true;
  }

  canInsertTextBefore(): false {
    return false;
  }

  canInsertTextAfter(): false {
    return false;
  }

  /** Stores the file mention mode in the chip and rebuilds the canonical markdown for it. */
  setFileMode(mode: FileMentionMode): this {
    const writable = this.getWritable();
    const data = writable.__data;
    const relativePath = data?.relativePath ?? writable.__value;
    writable.__data = { ...data, fileMode: mode };
    writable.__markdown = mode === "summary" && data?.fileSummary
      ? summaryMarkdownText(writable.__label, relativePath, data.fileSummary)
      : buildFileMentionMarkdown(relativePath, writable.__label, "file", mode);
    return writable;
  }

  /** Stores the local model's summary (row 2781); a summary mention then sends its text, not a link to read. */
  setSummaryText(summary: string | undefined): this {
    const writable = this.getWritable();
    const data = writable.__data;
    const relativePath = data?.relativePath ?? writable.__value;
    writable.__data = { ...data, fileSummary: summary };
    writable.__markdown = data?.fileMode === "summary" && summary
      ? summaryMarkdownText(writable.__label, relativePath, summary)
      : buildFileMentionMarkdown(relativePath, writable.__label, "file", normalizeFileMentionMode(data?.fileMode));
    return writable;
  }

  /** Row 3139: re-fetch finished (or failed) — settle the chip's label/markdown; a still-unknown payload stays dashed. */
  settlePending(settlement: { label?: string; markdown?: string; data?: MentionItemData; settled?: boolean }): this {
    const writable = this.getWritable();
    if (settlement.label !== undefined) {
      writable.__label = settlement.label;
      writable.setTextContent(displayLabel({ ...writable.getMention(), label: settlement.label }));
    }
    if (settlement.markdown !== undefined) writable.__markdown = settlement.markdown;
    if (settlement.data !== undefined) writable.__data = settlement.data;
    if (settlement.settled) writable.__pending = false;
    return writable;
  }

  getMention(): PromptMentionPayload {
    return {
      id: this.__mentionId,
      category: this.__category,
      label: this.getLatest().__label,
      value: this.__value,
      markdown: this.__markdown,
      description: this.__description,
      data: this.__data,
      ...(this.getLatest().__pending ? { pending: true } : {}),
    };
  }
}

export function $createPromptMentionNode(payload: PromptMentionPayload): PromptMentionNode {
  const node = new PromptMentionNode(payload);
  node.setMode("token");
  return $applyNodeReplacement(node);
}

export function $isPromptMentionNode(
  node: LexicalNode | null | undefined,
): node is PromptMentionNode {
  return node instanceof PromptMentionNode;
}
