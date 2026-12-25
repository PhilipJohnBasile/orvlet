// Plan block comments (specs/plan-approval.md): the plan is split into top-level markdown blocks the
// user can comment on while its approval is pending; the approval response carries every comment.
// Comments are renderer-held drafts keyed by task id and tool call id.
import { useSyncExternalStore } from "react";
import {
  PLAN_APPROVAL_COMMENT_EXCERPT_MAX_CHARS,
  PLAN_APPROVAL_COMMENT_MAX_CHARS,
  PLAN_APPROVAL_COMMENTS_CONTENT_KEY,
  PLAN_APPROVAL_COMMENTS_MAX,
  PLAN_APPROVAL_EDITED_PLAN_CONTENT_KEY,
  PLAN_APPROVAL_NOTE_CONTENT_KEY,
  PLAN_APPROVAL_NOTE_MAX_CHARS,
  type PlanApprovalCommentWire,
} from "@orvlet/shared";

export interface PlanBlock {
  index: number;
  markdown: string;
  excerpt: string;
}

const FENCE_RE = /^\s{0,3}(```+|~~~+)/;
const TOP_LEVEL_LIST_ITEM_RE = /^(?:[-*+]|\d+[.)])\s+/;

function excerptOf(markdown: string): string {
  const flat = markdown
    .replace(/^\s{0,3}(```+|~~~+).*$/gm, "")
    .replace(/[#>*_`]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return flat.length <= PLAN_APPROVAL_COMMENT_EXCERPT_MAX_CHARS
    ? flat
    : `${flat.slice(0, PLAN_APPROVAL_COMMENT_EXCERPT_MAX_CHARS - 1)}…`;
}

/**
 * Top-level blocks: headings, paragraphs, fenced code (never split) and each top-level list item
 * with its indented continuation lines. Blank lines separate blocks.
 */
export function splitPlanBlocks(markdown: string): PlanBlock[] {
  const blocks: string[] = [];
  let current: string[] = [];
  let fence: string | null = null;
  const flush = () => {
    const text = current.join("\n").replace(/\s+$/, "");
    if (text.trim()) blocks.push(text);
    current = [];
  };
  for (const line of markdown.replace(/\r\n/g, "\n").split("\n")) {
    const fenceMatch = FENCE_RE.exec(line);
    if (fence) {
      current.push(line);
      if (fenceMatch && fenceMatch[1]!.startsWith(fence[0]!) && fenceMatch[1]!.length >= fence.length) {
        fence = null;
        flush();
      }
      continue;
    }
    if (fenceMatch) {
      flush();
      fence = fenceMatch[1]!;
      current.push(line);
      continue;
    }
    if (!line.trim()) {
      flush();
      continue;
    }
    if (/^#{1,6}\s/.test(line) || TOP_LEVEL_LIST_ITEM_RE.test(line)) {
      flush();
      current.push(line);
      if (/^#{1,6}\s/.test(line)) flush();
      continue;
    }
    current.push(line);
  }
  flush();
  return blocks.map((block, index) => ({ index, markdown: block, excerpt: excerptOf(block) }));
}

export interface PlanBlockComment {
  blockIndex: number;
  blockExcerpt: string;
  comment: string;
}

export function planCommentsKey(taskId: string, toolCallId: string): string {
  return `${taskId}\u0000${toolCallId}`;
}

type Listener = () => void;
const EMPTY: readonly PlanBlockComment[] = Object.freeze([]);
const commentsByKey = new Map<string, readonly PlanBlockComment[]>();
const listeners = new Set<Listener>();

function emit(): void {
  for (const listener of listeners) listener();
}

export function getPlanComments(key: string): readonly PlanBlockComment[] {
  return commentsByKey.get(key) ?? EMPTY;
}

/** Adds, replaces (same block) or, with an empty comment, removes a block's comment. */
export function setPlanBlockComment(key: string, block: PlanBlock, comment: string): void {
  const text = comment.trim().slice(0, PLAN_APPROVAL_COMMENT_MAX_CHARS);
  const others = getPlanComments(key).filter((entry) => entry.blockIndex !== block.index);
  const next = text
    ? [...others, { blockIndex: block.index, blockExcerpt: block.excerpt, comment: text }]
        .sort((left, right) => left.blockIndex - right.blockIndex)
        .slice(0, PLAN_APPROVAL_COMMENTS_MAX)
    : others;
  if (next.length === 0) commentsByKey.delete(key);
  else commentsByKey.set(key, next);
  emit();
}

/** The user's edited plan (specs/plan-approval.md), a renderer draft under the same key. */
const editsByKey = new Map<string, string>();

export function getPlanEdit(key: string): string | null {
  return editsByKey.get(key) ?? null;
}

/** Stores the edited plan, or with null discards the edit. */
export function setPlanEdit(key: string, markdown: string | null): void {
  if (markdown === null) {
    if (editsByKey.delete(key)) emit();
    return;
  }
  editsByKey.set(key, markdown);
  emit();
}

export function usePlanEdit(key: string | null): string | null {
  return useSyncExternalStore(
    subscribe,
    () => (key ? getPlanEdit(key) : null),
    () => null,
  );
}

/** The short note typed with the plan decision (specs/app-ui-refresh-2026-10.md §9), a draft under the same key. */
const notesByKey = new Map<string, string>();

export function getPlanNote(key: string): string {
  return notesByKey.get(key) ?? "";
}

/** Stores the note (trimmed to the wire limit when read); an empty note discards it. */
export function setPlanNote(key: string, note: string): void {
  const bounded = note.slice(0, PLAN_APPROVAL_NOTE_MAX_CHARS);
  if (!bounded.trim()) {
    if (notesByKey.delete(key)) emit();
    return;
  }
  notesByKey.set(key, bounded);
  emit();
}

export function usePlanNote(key: string | null): string {
  return useSyncExternalStore(
    subscribe,
    () => (key ? getPlanNote(key) : ""),
    () => "",
  );
}

/** Adds the note to a plan approval response's content (unchanged without one). */
export function withPlanNote(
  content: Record<string, unknown> | undefined,
  note: string,
): Record<string, unknown> | undefined {
  const text = note.trim();
  return text ? { ...content, [PLAN_APPROVAL_NOTE_CONTENT_KEY]: text.slice(0, PLAN_APPROVAL_NOTE_MAX_CHARS) } : content;
}

/** Clears the comments, the note and the edited plan after an accepted answer. */
export function clearPlanComments(key: string): void {
  const hadComments = commentsByKey.delete(key);
  const hadEdit = editsByKey.delete(key);
  const hadNote = notesByKey.delete(key);
  if (hadComments || hadEdit || hadNote) emit();
}

/** Adds the edited plan to a plan approval response's content (unchanged without one). */
export function withPlanEdit(
  content: Record<string, unknown> | undefined,
  editedPlan: string | null,
): Record<string, unknown> | undefined {
  return editedPlan ? { ...content, [PLAN_APPROVAL_EDITED_PLAN_CONTENT_KEY]: editedPlan } : content;
}

function subscribe(listener: Listener): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function usePlanComments(key: string | null): readonly PlanBlockComment[] {
  return useSyncExternalStore(
    subscribe,
    () => (key ? getPlanComments(key) : EMPTY),
    () => EMPTY,
  );
}

/** Adds the comments to a plan approval response's content (unchanged when there are none). */
export function withPlanApprovalComments(
  content: Record<string, unknown> | undefined,
  comments: readonly PlanBlockComment[],
): Record<string, unknown> | undefined {
  if (comments.length === 0) return content;
  const wire: PlanApprovalCommentWire[] = comments.map((entry) => ({
    blockIndex: entry.blockIndex,
    blockExcerpt: entry.blockExcerpt,
    comment: entry.comment,
  }));
  return { ...content, [PLAN_APPROVAL_COMMENTS_CONTENT_KEY]: wire };
}
