// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3137: the prompt stash. A shortcut saves the draft and its file attachments; with an empty composer
// it brings one back (or opens a menu when there are several). Stashes live in this device's local
// storage, so they survive a restart. Attachments are kept by their local path for a stated period;
// after that the menu shows "Attach again". Pure apart from the storage handle.

export const PROMPT_STASH_STORAGE_KEY = "orvlet-composer-stash:v1";
/** How long a stashed attachment is promised to stay available. */
export const STASH_ATTACHMENT_RETENTION_MS = 7 * 24 * 60 * 60 * 1000;
export const STASH_MAX_ENTRIES = 50;

export interface StashedAttachment {
  localPath: string;
  filename: string;
  expiresAt: number;
}

/**
 * Row 3139: the prompt-context chips that live outside the editor state (review comments and picked
 * elements), as plain payloads. A picked element's live-page check is a function and never stored;
 * it restores as its captured snapshot.
 */
export interface StashedPromptContexts {
  codeComments: readonly Record<string, unknown>[];
  webElements: readonly Record<string, unknown>[];
  /** Row 3151: Appshot window texts stashed with the draft. */
  appWindowContexts?: readonly Record<string, unknown>[];
}

export interface PromptStashEntry {
  id: string;
  savedAt: number;
  text: string;
  editorStateJson?: string;
  attachments: StashedAttachment[];
  /** Attachments that could not be kept (for example a pasted image with no file behind it). */
  droppedAttachmentCount: number;
  contexts?: StashedPromptContexts;
}

/** Row 3139/3151: keeps stashed prompt-context chips that are at least shaped like chips. */
export function sanitizeStashContexts(value: unknown): StashedPromptContexts | undefined {
  if (!value || typeof value !== "object") return undefined;
  const record = value as Record<string, unknown>;
  const list = (items: unknown): Record<string, unknown>[] =>
    Array.isArray(items)
      ? items.filter((item): item is Record<string, unknown> => Boolean(item) && typeof item === "object" && typeof (item as Record<string, unknown>).id === "string")
      : [];
  const codeComments = list(record.codeComments);
  const webElements = list(record.webElements);
  const appWindowContexts = list(record.appWindowContexts);
  return codeComments.length > 0 || webElements.length > 0 || appWindowContexts.length > 0
    ? { codeComments, webElements, ...(appWindowContexts.length > 0 ? { appWindowContexts } : {}) }
    : undefined;
}

type StorageLike = Pick<Storage, "getItem" | "setItem">;

function storage(): StorageLike | null {
  try {
    return typeof window === "undefined" ? null : window.localStorage;
  } catch {
    return null;
  }
}

function isEntry(value: unknown): value is PromptStashEntry {
  if (!value || typeof value !== "object") return false;
  const entry = value as Record<string, unknown>;
  return typeof entry.id === "string" && typeof entry.savedAt === "number" && typeof entry.text === "string" && Array.isArray(entry.attachments);
}

export function listPromptStashes(store: StorageLike | null = storage()): PromptStashEntry[] {
  if (!store) return [];
  try {
    const parsed: unknown = JSON.parse(store.getItem(PROMPT_STASH_STORAGE_KEY) ?? "[]");
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(isEntry)
      .map((entry) => {
        const contexts = sanitizeStashContexts(entry.contexts);
        return contexts ? { ...entry, contexts } : entry;
      })
      .sort((a, b) => b.savedAt - a.savedAt);
  } catch {
    return [];
  }
}

function write(entries: PromptStashEntry[], store: StorageLike | null): void {
  if (!store) return;
  try {
    store.setItem(PROMPT_STASH_STORAGE_KEY, JSON.stringify(entries.slice(0, STASH_MAX_ENTRIES)));
  } catch {
    // A full or blocked store leaves the stash as it was.
  }
}

export function addPromptStash(
  input: {
    text: string;
    editorStateJson?: string;
    attachments: ReadonlyArray<{ localPath?: string; filename: string }>;
    id?: string;
    contexts?: {
      codeComments: readonly object[];
      webElements: readonly object[];
      appWindowContexts?: readonly object[];
    };
  },
  now = Date.now(),
  store: StorageLike | null = storage(),
): PromptStashEntry | null {
  const kept = input.attachments.filter((item): item is { localPath: string; filename: string } => Boolean(item.localPath));
  const contexts = sanitizeStashContexts(input.contexts);
  if (!input.text.trim() && kept.length === 0 && !contexts) return null;
  const entry: PromptStashEntry = {
    id: input.id ?? `stash-${now}-${Math.random().toString(36).slice(2, 8)}`,
    savedAt: now,
    text: input.text,
    ...(input.editorStateJson ? { editorStateJson: input.editorStateJson } : {}),
    attachments: kept.map((item) => ({ localPath: item.localPath, filename: item.filename, expiresAt: now + STASH_ATTACHMENT_RETENTION_MS })),
    droppedAttachmentCount: input.attachments.length - kept.length,
    ...(contexts ? { contexts } : {}),
  };
  write([entry, ...listPromptStashes(store)], store);
  return entry;
}

export function removePromptStash(id: string, store: StorageLike | null = storage()): void {
  write(listPromptStashes(store).filter((entry) => entry.id !== id), store);
}

export function isStashAttachmentExpired(attachment: StashedAttachment, now = Date.now()): boolean {
  return attachment.expiresAt <= now;
}

/** One line for the menu: the first non-empty line of the draft, shortened. */
export function stashPreview(entry: Pick<PromptStashEntry, "text" | "attachments">): string {
  const line = entry.text.split("\n").find((part) => part.trim().length > 0)?.trim() ?? "";
  if (line) return line.length > 90 ? `${line.slice(0, 89)}…` : line;
  return entry.attachments.length > 0 ? `${entry.attachments.length} attachment${entry.attachments.length === 1 ? "" : "s"}` : "Empty draft";
}
