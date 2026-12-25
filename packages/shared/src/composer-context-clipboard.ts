// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Structured clipboard snapshot codec for copying composer context chips across tasks
// (specs/composer-and-thread-ergonomics.md).

import { z } from "zod";

export const ORVLET_COMPOSER_SNAPSHOT_MIME = "application/x-orvlet-composer-snapshot+json";
const MAX_SNAPSHOT_JSON_BYTES = 128 * 1024;
const MAX_TEXT_CHARS = 100_000;
const MAX_EXCERPT_CHARS = 4_000;
const MAX_CHIPS = 32;

export const composerSnapshotFileChipSchema = z.object({
  kind: z.literal("file"),
  path: z.string().trim().min(1).max(1024),
  label: z.string().trim().min(1).max(256).optional(),
  fileKind: z.enum(["file", "directory"]).optional(),
  fileMode: z.enum(["path", "contents", "summary"]).optional(),
  fileSummary: z.string().max(MAX_EXCERPT_CHARS).optional(),
  startLine: z.number().int().positive().optional(),
  endLine: z.number().int().positive().optional(),
});

export const composerSnapshotSelectionChipSchema = z.object({
  kind: z.literal("selection"),
  sourceRowId: z.number().int().nonnegative().optional(),
  sourceRole: z.enum(["user", "assistant"]).optional(),
  sourceLabel: z.string().trim().min(1).max(160).optional(),
  sourcePath: z.string().trim().min(1).max(1024).optional(),
  excerpt: z.string().trim().min(1).max(MAX_EXCERPT_CHARS),
  preview: z.string().trim().min(1).max(240).optional(),
});

export const composerSnapshotQuoteChipSchema = z.object({
  kind: z.literal("quote"),
  sourceRowId: z.number().int().nonnegative().optional(),
  authorLabel: z.string().trim().min(1).max(120),
  excerpt: z.string().trim().min(1).max(MAX_EXCERPT_CHARS),
});

export const composerSnapshotSideChatChipSchema = z.object({
  kind: z.literal("sideChat"),
  childSessionId: z.string().trim().min(1).max(256),
  parentSessionId: z.string().trim().min(1).max(256).optional(),
  title: z.string().trim().min(1).max(160),
  summary: z.string().trim().min(1).max(MAX_EXCERPT_CHARS),
});

export const composerSnapshotCodeCommentChipSchema = z.object({
  kind: z.literal("codeComment"),
  filePath: z.string().trim().min(1).max(1024),
  startLine: z.number().int().positive(),
  endLine: z.number().int().positive(),
  comment: z.string().trim().min(1).max(MAX_EXCERPT_CHARS),
  snippet: z.string().max(MAX_EXCERPT_CHARS).optional(),
});

export const composerSnapshotChipSchema = z.discriminatedUnion("kind", [
  composerSnapshotFileChipSchema,
  composerSnapshotSelectionChipSchema,
  composerSnapshotQuoteChipSchema,
  composerSnapshotSideChatChipSchema,
  composerSnapshotCodeCommentChipSchema,
]);

export type ComposerSnapshotChip = z.infer<typeof composerSnapshotChipSchema>;

export const composerContextSnapshotSchema = z.object({
  version: z.literal(1),
  workspaceKey: z.string().min(1).max(2048).optional(),
  text: z.string().max(MAX_TEXT_CHARS),
  chips: z.array(composerSnapshotChipSchema).max(MAX_CHIPS),
});

export type ComposerContextSnapshot = z.infer<typeof composerContextSnapshotSchema>;

export interface SerializedComposerSnapshot {
  mime: typeof ORVLET_COMPOSER_SNAPSHOT_MIME;
  json: string;
  plainText: string;
}

function formatChipPlainText(chip: ComposerSnapshotChip): string {
  switch (chip.kind) {
    case "file": {
      const range =
        chip.startLine !== undefined
          ? chip.endLine && chip.endLine !== chip.startLine
            ? `:${chip.startLine}-${chip.endLine}`
            : `:${chip.startLine}`
          : "";
      return `@${chip.path}${range}`;
    }
    case "selection": {
      const header = chip.sourceLabel ? `> [${chip.sourceLabel}]` : ">";
      return `${header} ${chip.excerpt.replace(/\n/gu, "\n> ")}`;
    }
    case "quote":
      return `> Replying to ${chip.authorLabel}:\n> ${chip.excerpt.replace(/\n/gu, "\n> ")}`;
    case "sideChat":
      return `[Side chat: ${chip.title}]\n${chip.summary}`;
    case "codeComment": {
      const lines =
        chip.endLine !== chip.startLine ? `L${chip.startLine}-L${chip.endLine}` : `L${chip.startLine}`;
      return `[Comment on ${chip.filePath}:${lines}] ${chip.comment}`;
    }
  }
}

export function buildComposerSnapshotPlainText(snapshot: ComposerContextSnapshot): string {
  const parts: string[] = [];
  const trimmedText = snapshot.text.trim();
  if (trimmedText) parts.push(trimmedText);
  for (const chip of snapshot.chips) {
    const formatted = formatChipPlainText(chip).trim();
    if (formatted) parts.push(formatted);
  }
  return parts.join("\n\n");
}

function clampChip(chip: ComposerSnapshotChip): ComposerSnapshotChip {
  switch (chip.kind) {
    case "file":
      return {
        ...chip,
        path: chip.path.trim().slice(0, 1024),
        ...(chip.label ? { label: chip.label.trim().slice(0, 256) } : {}),
      };
    case "selection":
      return {
        ...chip,
        excerpt: chip.excerpt.trim().slice(0, MAX_EXCERPT_CHARS),
        ...(chip.preview ? { preview: chip.preview.trim().slice(0, 240) } : {}),
        ...(chip.sourceLabel ? { sourceLabel: chip.sourceLabel.trim().slice(0, 160) } : {}),
      };
    case "quote":
      return {
        ...chip,
        authorLabel: chip.authorLabel.trim().slice(0, 120) || "Assistant",
        excerpt: chip.excerpt.trim().slice(0, MAX_EXCERPT_CHARS),
      };
    case "sideChat":
      return {
        ...chip,
        title: chip.title.trim().slice(0, 160) || "Side chat",
        summary: chip.summary.trim().slice(0, MAX_EXCERPT_CHARS),
      };
    case "codeComment":
      return {
        ...chip,
        filePath: chip.filePath.trim().slice(0, 1024),
        comment: chip.comment.trim().slice(0, MAX_EXCERPT_CHARS),
        ...(chip.snippet !== undefined ? { snippet: chip.snippet.slice(0, MAX_EXCERPT_CHARS) } : {}),
      };
  }
}

export function serializeComposerSnapshot(input: {
  text: string;
  chips: readonly ComposerSnapshotChip[];
  workspaceKey?: string;
}): SerializedComposerSnapshot | null {
  const normalizedChips = input.chips.slice(0, MAX_CHIPS).map(clampChip);
  const candidate: ComposerContextSnapshot = {
    version: 1,
    workspaceKey: input.workspaceKey,
    text: input.text.slice(0, MAX_TEXT_CHARS),
    chips: normalizedChips,
  };
  const parsed = composerContextSnapshotSchema.safeParse(candidate);
  if (!parsed.success) return null;

  let json = JSON.stringify(parsed.data);
  if (json.length > MAX_SNAPSHOT_JSON_BYTES) {
    // Shed chips from the tail if the combined payload exceeds the clipboard cap.
    const trimmedChips = [...parsed.data.chips];
    while (trimmedChips.length > 0 && JSON.stringify({ ...parsed.data, chips: trimmedChips }).length > MAX_SNAPSHOT_JSON_BYTES) {
      trimmedChips.pop();
    }
    const shrunk: ComposerContextSnapshot = {
      version: 1,
      workspaceKey: parsed.data.workspaceKey,
      text: parsed.data.text.slice(0, Math.min(parsed.data.text.length, MAX_SNAPSHOT_JSON_BYTES / 2)),
      chips: trimmedChips,
    };
    json = JSON.stringify(shrunk);
    if (json.length > MAX_SNAPSHOT_JSON_BYTES) return null;
    return {
      mime: ORVLET_COMPOSER_SNAPSHOT_MIME,
      json,
      plainText: buildComposerSnapshotPlainText(shrunk),
    };
  }

  return {
    mime: ORVLET_COMPOSER_SNAPSHOT_MIME,
    json,
    plainText: buildComposerSnapshotPlainText(parsed.data),
  };
}

export function parseComposerSnapshotJson(raw: string): ComposerContextSnapshot | null {
  if (!raw || raw.length > MAX_SNAPSHOT_JSON_BYTES) return null;
  let decoded: unknown;
  try {
    decoded = JSON.parse(raw);
  } catch {
    return null;
  }
  const parsed = composerContextSnapshotSchema.safeParse(decoded);
  return parsed.success ? parsed.data : null;
}
