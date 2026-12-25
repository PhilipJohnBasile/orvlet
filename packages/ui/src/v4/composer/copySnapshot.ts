// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Copy/paste snapshot chips across task composers (specs/composer-and-thread-ergonomics.md).

import {
  ORVLET_COMPOSER_SNAPSHOT_MIME,
  parseComposerSnapshotJson,
  serializeComposerSnapshot,
  type ComposerContextSnapshot,
  type ComposerSnapshotChip,
  type SerializedComposerSnapshot,
} from "@orvlet/shared/composer-context-clipboard";
import { $getRoot, type NodeKey } from "lexical";
import { $isPromptMentionNode } from "@/mentions/nodes/PromptMentionNode.js";
import { summaryMarkdownText } from "@orvlet/shared/file-mention-local";
import { joinFilePath } from "@/lib/path.js";
import { buildFileMentionMarkdown } from "@/mentions/mentionMarkdown.js";
import type { LexicalChatInputHandle } from "@/LexicalChatInput.js";
import type { CodeCommentComposerAttachment } from "@/lib/codeCommentContext.js";
import type { ConversationSelectionDisplayReference, ConversationSelectionText } from "@/lib/conversationSelectionReference.js";
import type { QuoteReplyAttachment } from "@/lib/quoteReplyContext.js";
import {
  createSideChatReferenceAttachment,
  type SideChatReferenceAttachment,
} from "@/lib/sideChatReference.js";

type SnapshotFile = Omit<Extract<ComposerSnapshotChip, { kind: "file" }>, "kind">;

export interface ComposerSnapshotBuildInput {
  text: string;
  workspaceKey?: string;
  filePaths?: readonly SnapshotFile[];
  conversationSelections?: readonly ConversationSelectionDisplayReference[];
  quoteReplies?: readonly QuoteReplyAttachment[];
  sideChatReferences?: readonly SideChatReferenceAttachment[];
  codeComments?: readonly CodeCommentComposerAttachment[];
}

export interface RestoredComposerSnapshotContexts {
  text: string;
  fileMentions: SnapshotFile[];
  conversationSelections: Array<ConversationSelectionText & { sourceTitle?: string }>;
  quoteReplies: QuoteReplyAttachment[];
  sideChatReferences: SideChatReferenceAttachment[];
  codeComments: CodeCommentComposerAttachment[];
  chipCount: number;
}

function snapshotFileKey(file: SnapshotFile): string {
  return JSON.stringify([file.path, file.startLine, file.endLine, file.fileMode ?? "path"]);
}

export function $readComposerSnapshotFiles(): Map<NodeKey, SnapshotFile> {
  const files = new Map<NodeKey, SnapshotFile>();
  for (const node of $getRoot().getAllTextNodes()) {
    if (!$isPromptMentionNode(node)) continue;
    const { category, value, label, data } = node.getMention();
    if (category !== "files") continue;
    const path = data?.relativePath ?? data?.path ?? value;
    if (!path.trim()) continue;
    files.set(node.getKey(), {
      path,
      label,
      fileKind: data?.kind === "directory" ? "directory" : "file",
      fileMode: data?.fileMode,
      fileSummary: data?.fileSummary?.slice(0, 4_000),
      startLine: data?.startLine,
      endLine: data?.endLine,
    });
  }
  return files;
}

export function restoreComposerSnapshotFiles(
  input: LexicalChatInputHandle,
  files: readonly SnapshotFile[],
  workspacePath: string,
): void {
  if (files.length === 0) return;
  const existing = input.getEditorState().read(() => new Set(
    [...$readComposerSnapshotFiles().values()].map(snapshotFileKey),
  ));
  for (const file of files) {
    const key = snapshotFileKey(file);
    if (existing.has(key)) continue;
    existing.add(key);
    const { path, fileKind = "file", fileMode = "path", startLine, endLine } = file;
    const label = file.label || path.split("/").filter(Boolean).pop() || path;
    const markdown = fileMode === "summary" && file.fileSummary
      ? summaryMarkdownText(label, path, file.fileSummary)
      : buildFileMentionMarkdown(path, label, fileKind, fileMode);
    input.appendFileMention(label, path, markdown, {
      kind: fileKind,
      fileMode: file.fileMode,
      fileSummary: file.fileSummary,
      relativePath: path,
      path: joinFilePath(workspacePath, path),
      startLine,
      endLine,
    });
  }
}

export function buildComposerClipboardSnapshot(
  input: ComposerSnapshotBuildInput,
): SerializedComposerSnapshot | null {
  const chips: ComposerSnapshotChip[] = [];

  const seenFiles = new Set<string>();
  for (const file of input.filePaths ?? []) {
    const key = snapshotFileKey(file);
    if (!file.path.trim() || seenFiles.has(key)) continue;
    seenFiles.add(key);
    chips.push({ kind: "file", ...file });
  }

  for (const sel of input.conversationSelections ?? []) {
    if (!sel.text.trim()) continue;
    const sourceRowId = "sourceRowId" in sel ? sel.sourceRowId : undefined;
    const sourceRole =
      "contentType" in sel && (sel.contentType === "user" || sel.contentType === "assistant")
        ? sel.contentType
        : undefined;
    const sourceLabel = "sourceTitle" in sel ? sel.sourceTitle : sel.path;
    chips.push({
      kind: "selection",
      ...(sourceRowId !== undefined ? { sourceRowId } : {}),
      ...(sourceRole ? { sourceRole } : {}),
      ...(sourceLabel ? { sourceLabel } : {}),
      ...(sel.path ? { sourcePath: sel.path.slice(0, 1024) } : {}),
      excerpt: sel.text,
    });
  }

  for (const quote of input.quoteReplies ?? []) {
    if (!quote.excerpt.trim()) continue;
    chips.push({
      kind: "quote",
      ...(quote.sourceRowId !== undefined ? { sourceRowId: quote.sourceRowId } : {}),
      authorLabel: quote.authorLabel,
      excerpt: quote.excerpt,
    });
  }

  for (const sideChat of input.sideChatReferences ?? []) {
    if (!sideChat.childSessionId.trim()) continue;
    chips.push({
      kind: "sideChat",
      childSessionId: sideChat.childSessionId,
      ...(sideChat.parentSessionId ? { parentSessionId: sideChat.parentSessionId } : {}),
      title: sideChat.title,
      summary: sideChat.summary,
    });
  }

  for (const comment of input.codeComments ?? []) {
    const filePath = (comment.sourcePath ?? comment.sourceTitle).trim();
    if (!filePath || !comment.comment.trim()) continue;
    chips.push({
      kind: "codeComment",
      filePath,
      startLine: Math.max(1, Math.round(comment.startLine)),
      endLine: Math.max(1, Math.round(comment.endLine)),
      comment: comment.comment,
      ...(comment.selectedText ? { snippet: comment.selectedText } : {}),
    });
  }

  if (!input.text.trim() && chips.length === 0) return null;
  return serializeComposerSnapshot({ text: input.text, chips, workspaceKey: input.workspaceKey });
}

export function writeComposerSnapshotToClipboardData(
  clipboardData: Pick<DataTransfer, "setData">,
  snapshot: SerializedComposerSnapshot,
): boolean {
  try {
    clipboardData.setData("text/plain", snapshot.plainText);
    clipboardData.setData(ORVLET_COMPOSER_SNAPSHOT_MIME, snapshot.json);
    return true;
  } catch {
    return false;
  }
}

export function readComposerSnapshotFromClipboardData(
  clipboardData: Pick<DataTransfer, "getData"> | null | undefined,
): ComposerContextSnapshot | null {
  if (!clipboardData) return null;
  try {
    const raw = clipboardData.getData(ORVLET_COMPOSER_SNAPSHOT_MIME);
    if (!raw) return null;
    return parseComposerSnapshotJson(raw);
  } catch {
    return null;
  }
}

export function extractComposerContextsFromSnapshot(
  snapshot: ComposerContextSnapshot,
  target: {
    workspacePath: string;
    workspaceIdentity?: string;
    sessionId: string | null;
    now?: number;
  },
): RestoredComposerSnapshotContexts {
  const now = target.now ?? Date.now();
  const workspaceKey = target.workspaceIdentity?.trim() || target.workspacePath;
  const fileMentions: RestoredComposerSnapshotContexts["fileMentions"] = [];
  const conversationSelections: RestoredComposerSnapshotContexts["conversationSelections"] = [];
  const quoteReplies: QuoteReplyAttachment[] = [];
  const sideChatReferences: SideChatReferenceAttachment[] = [];
  const codeComments: CodeCommentComposerAttachment[] = [];

  snapshot.chips.forEach((chip, index) => {
    switch (chip.kind) {
      case "file": {
        if (snapshot.workspaceKey !== undefined && snapshot.workspaceKey !== workspaceKey) break;
        const { kind: _, ...file } = chip;
        fileMentions.push(file);
        break;
      }
      case "selection": {
        const path = chip.sourcePath ?? (snapshot.workspaceKey === undefined ? chip.sourceLabel : undefined);
        conversationSelections.push({
          text: chip.excerpt,
          ...(path ? { path } : {}),
          ...(chip.sourceLabel ? { sourceTitle: chip.sourceLabel } : {}),
        });
        break;
      }
      case "quote":
        quoteReplies.push({
          id: `paste-quote:${now}:${index}`,
          workspaceKey,
          targetSessionId: target.sessionId,
          ...(chip.sourceRowId !== undefined ? { sourceRowId: chip.sourceRowId } : {}),
          authorLabel: chip.authorLabel,
          excerpt: chip.excerpt,
          createdAt: now,
        });
        break;
      case "sideChat":
        sideChatReferences.push(
          createSideChatReferenceAttachment({
            id: `paste-side-chat:${chip.childSessionId}:${now}:${index}`,
            workspacePath: target.workspacePath,
            ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
            parentSessionId: target.sessionId ?? chip.parentSessionId ?? "",
            childSessionId: chip.childSessionId,
            title: chip.title,
            summary: chip.summary,
            createdAt: now,
          }),
        );
        break;
      case "codeComment":
        codeComments.push({
          id: `paste-comment:${now}:${index}`,
          workspacePath: target.workspacePath,
          ...(target.workspaceIdentity ? { workspaceIdentity: target.workspaceIdentity } : {}),
          sourcePath: chip.filePath,
          sourceTitle: chip.filePath.split("/").pop() || chip.filePath,
          startLine: chip.startLine,
          endLine: chip.endLine,
          comment: chip.comment,
          selectedText: chip.snippet ?? "",
        });
        break;
    }
  });

  return {
    text: snapshot.text,
    fileMentions,
    conversationSelections,
    quoteReplies,
    sideChatReferences,
    codeComments,
    chipCount: snapshot.chips.length,
  };
}
