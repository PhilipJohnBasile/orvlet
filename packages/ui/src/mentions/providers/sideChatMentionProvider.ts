// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Mention provider for `@side-chat` ask-first composer references.

import type { MentionItem } from "@/mentions/mentionTypes.js";
import {
  listActiveSideChats,
  normalizeSideChatWorkspaceKey,
} from "@/lib/sideChatReference.js";

export function isSideChatMentionQuery(query: string): boolean {
  const trimmed = query.trim().toLowerCase();
  return (
    trimmed === "side-chat" ||
    trimmed === "sidechat" ||
    trimmed.startsWith("side-chat ") ||
    trimmed.startsWith("side-chat:") ||
    trimmed.startsWith("side ")
  );
}

export function extractSideChatMentionFilter(query: string): string {
  const trimmed = query.trim();
  const match = /^(?:side-chat|sidechat|side)(?:\s+|:)?([\s\S]*)$/iu.exec(trimmed);
  return match?.[1]?.trim() ?? "";
}

export function buildSideChatMentionItems(options: {
  workspacePath: string;
  workspaceIdentity?: string;
  parentSessionId?: string | null;
  query: string;
}): MentionItem[] {
  const workspaceKey = normalizeSideChatWorkspaceKey(
    options.workspacePath,
    options.workspaceIdentity,
  );
  const records = listActiveSideChats(workspaceKey, options.parentSessionId);
  if (records.length === 0) return [];

  const filter = (
    isSideChatMentionQuery(options.query)
      ? extractSideChatMentionFilter(options.query)
      : options.query.trim()
  ).toLowerCase();

  return records
    .filter((record) => {
      if (!filter) return true;
      return `${record.title} ${record.summary}`.toLowerCase().includes(filter);
    })
    .map((record) => ({
      id: `side-chat-ref:${record.childSessionId}`,
      category: "context",
      label: `side-chat:${record.title}`,
      displayLabel: record.title,
      description: record.summary.slice(0, 120),
      value: `side-chat:${record.childSessionId}`,
      markdown: "",
      keywords: ["side-chat", "side", "sidechat", record.title],
      data: {
        sideChatReference: {
          workspaceKey: record.workspaceKey,
          parentSessionId: record.parentSessionId,
          childSessionId: record.childSessionId,
          title: record.title,
          summary: record.summary,
        },
      },
    }));
}
