// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Workspace-identity-scoped side-chat registry, ask-first add-to-chat bus, and prompt
// serialization for `@side-chat` composer references (specs/composer-and-thread-ergonomics.md).
// Preserves the ask-first boundary (rows 3199/3207): adding a reference only populates the draft.

export interface SideChatReferenceAttachment {
  id: string;
  workspaceKey: string;
  parentSessionId: string;
  childSessionId: string;
  title: string;
  summary: string;
  createdAt: number;
}

export interface ActiveSideChatRecord {
  workspaceKey: string;
  parentSessionId: string;
  childSessionId: string;
  title: string;
  summary: string;
  updatedAt: number;
}

const MAX_TITLE_CHARS = 120;
const MAX_SUMMARY_CHARS = 1_200;
const MAX_SIDE_CHAT_REFERENCES = 6;
const BLOCK_START_RE = /^<!--\s*orvlet-side-chat-ref:start\s+([A-Za-z0-9_.:-]+)\s*-->$/u;
const BLOCK_END = "<!-- orvlet-side-chat-ref:end -->";

const activeSideChats = new Map<string, ActiveSideChatRecord>();
const registryListeners = new Set<() => void>();
const addListeners = new Set<(ref: SideChatReferenceAttachment) => void>();

function registryKey(workspaceKey: string, childSessionId: string): string {
  return `${workspaceKey}\u0000${childSessionId}`;
}

function notifyRegistry(): void {
  for (const listener of registryListeners) listener();
}

export function normalizeSideChatWorkspaceKey(
  workspacePath: string,
  workspaceIdentity?: string,
): string {
  return workspaceIdentity?.trim() || workspacePath;
}

export function buildBoundedSideChatSummary(input: {
  title?: string;
  messages?: readonly { role: "user" | "assistant"; text: string }[];
  fallbackText?: string;
}): string {
  const lines: string[] = [];
  for (const msg of input.messages ?? []) {
    const clean = msg.text.replace(/\s+/gu, " ").trim();
    if (!clean) continue;
    const prefix = msg.role === "user" ? "Q:" : "A:";
    lines.push(`${prefix} ${clean}`);
  }
  const raw = (lines.length > 0 ? lines.join("\n") : (input.fallbackText ?? "")).trim();
  if (!raw) {
    return `Context from side chat "${(input.title ?? "Side chat").trim().slice(0, MAX_TITLE_CHARS)}".`;
  }
  if (raw.length <= MAX_SUMMARY_CHARS) return raw;
  return `${raw.slice(0, MAX_SUMMARY_CHARS - 1).trimEnd()}…`;
}

export function createSideChatReferenceAttachment(input: {
  workspacePath: string;
  workspaceIdentity?: string;
  parentSessionId: string;
  childSessionId: string;
  title: string;
  summary: string;
  id?: string;
  createdAt?: number;
}): SideChatReferenceAttachment {
  const workspaceKey = normalizeSideChatWorkspaceKey(input.workspacePath, input.workspaceIdentity);
  const title = input.title.replace(/\s+/gu, " ").trim().slice(0, MAX_TITLE_CHARS) || "Side chat";
  const summary = buildBoundedSideChatSummary({ title, fallbackText: input.summary });
  return {
    id: input.id ?? `side-chat:${input.childSessionId}`,
    workspaceKey,
    parentSessionId: input.parentSessionId,
    childSessionId: input.childSessionId,
    title,
    summary,
    createdAt: input.createdAt ?? Date.now(),
  };
}

export function registerActiveSideChat(record: Omit<ActiveSideChatRecord, "updatedAt">): void {
  const key = registryKey(record.workspaceKey, record.childSessionId);
  const title = record.title.replace(/\s+/gu, " ").trim().slice(0, MAX_TITLE_CHARS) || "Side chat";
  const summary = buildBoundedSideChatSummary({ title, fallbackText: record.summary });
  const existing = activeSideChats.get(key);
  if (
    existing &&
    existing.parentSessionId === record.parentSessionId &&
    existing.title === title &&
    existing.summary === summary
  ) {
    return;
  }
  activeSideChats.set(key, {
    ...record,
    title,
    summary,
    updatedAt: Date.now(),
  });
  notifyRegistry();
}

export function unregisterActiveSideChat(workspaceKey: string, childSessionId: string): void {
  if (activeSideChats.delete(registryKey(workspaceKey, childSessionId))) {
    notifyRegistry();
  }
}

export function listActiveSideChats(
  workspaceKey: string,
  parentSessionId?: string | null,
): ActiveSideChatRecord[] {
  const out: ActiveSideChatRecord[] = [];
  for (const record of activeSideChats.values()) {
    if (record.workspaceKey !== workspaceKey) continue;
    if (parentSessionId && record.parentSessionId !== parentSessionId) continue;
    out.push(record);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

export function subscribeActiveSideChats(listener: () => void): () => void {
  registryListeners.add(listener);
  return () => {
    registryListeners.delete(listener);
  };
}

/**
 * Ask-first handoff from a side chat into its parent composer draft.
 * Strictly inserts a chip into the draft; NEVER sends a message automatically.
 */
export function requestAddSideChatReference(reference: SideChatReferenceAttachment): void {
  for (const listener of addListeners) {
    listener(reference);
  }
}

export function onAddSideChatReference(
  listener: (reference: SideChatReferenceAttachment) => void,
): () => void {
  addListeners.add(listener);
  return () => {
    addListeners.delete(listener);
  };
}

export function buildSideChatReferenceCopyMarkdown(reference: SideChatReferenceAttachment): string {
  return `[Side chat: ${reference.title}]\n${reference.summary}`;
}

function serializeOneReference(reference: SideChatReferenceAttachment): string {
  const safeId = reference.childSessionId.replace(/[^A-Za-z0-9_.:-]/gu, "_").slice(0, 128) || "side";
  const safeTitle = reference.title.replace(/[\r\n]+/gu, " ").trim().slice(0, MAX_TITLE_CHARS);
  return [
    `<!-- orvlet-side-chat-ref:start ${safeId} -->`,
    `Side chat: ${safeTitle}`,
    reference.summary,
    BLOCK_END,
  ].join("\n");
}

export function buildPromptWithSideChatReferences(
  text: string,
  references: readonly SideChatReferenceAttachment[],
): string {
  if (references.length === 0) return text;
  const blocks = references.slice(0, MAX_SIDE_CHAT_REFERENCES).map(serializeOneReference).join("\n\n");
  const trimmed = text.trimEnd();
  return trimmed ? `${trimmed}\n\n${blocks}` : blocks;
}

export function parsePromptSideChatReferences(
  content: string,
  workspace?: { workspacePath: string; workspaceIdentity?: string },
): {
  visibleContent: string;
  sideChatReferences: SideChatReferenceAttachment[];
} {
  const references: SideChatReferenceAttachment[] = [];
  let remaining = content.trimEnd();
  const workspaceKey = workspace
    ? normalizeSideChatWorkspaceKey(workspace.workspacePath, workspace.workspaceIdentity)
    : "";

  while (remaining.endsWith(BLOCK_END)) {
    const endIdx = remaining.length - BLOCK_END.length;
    const beforeEnd = remaining.slice(0, endIdx).trimEnd();
    const lines = beforeEnd.split("\n");
    let startLineIndex = -1;
    let childSessionId = "";
    for (let i = lines.length - 1; i >= 0; i -= 1) {
      const match = BLOCK_START_RE.exec(lines[i]!.trim());
      if (match?.[1]) {
        startLineIndex = i;
        childSessionId = match[1];
        break;
      }
    }
    if (startLineIndex < 0) break;
    const bodyLines = lines.slice(startLineIndex + 1);
    const titleLine = bodyLines[0] ?? "";
    const title = titleLine.startsWith("Side chat:")
      ? titleLine.slice("Side chat:".length).trim()
      : "Side chat";
    const summary = (titleLine.startsWith("Side chat:") ? bodyLines.slice(1) : bodyLines)
      .join("\n")
      .trim();
    references.unshift({
      id: `side-chat:${childSessionId}`,
      workspaceKey,
      parentSessionId: "",
      childSessionId,
      title: title || "Side chat",
      summary,
      createdAt: 0,
    });
    remaining = lines.slice(0, startLineIndex).join("\n").trimEnd();
  }

  return {
    visibleContent: references.length > 0 ? remaining : content,
    sideChatReferences: references,
  };
}

/** Reset registry in tests. */
export function resetSideChatReferenceRegistryForTests(): void {
  activeSideChats.clear();
  notifyRegistry();
}
