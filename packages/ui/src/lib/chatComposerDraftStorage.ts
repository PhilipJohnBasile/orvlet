/**
 * previous composer The draft localStorage Persistence cleanup.
 *
 * store The end: composer The content of the draft ( composerDraftByScopeId)Write with persistence
 * (persistComposerDraft/readPersistedComposerDraft)It is old ChatView/composer to remove,
 * v4 composer Do not do local persistence. Only deletes are kept here task Time to clean the historical version of the rest of the draft key
 * janitor Logically, avoid the old installation upgrade localStorage The deleted task draft remains permanent.
 */
import { logger } from "@/logger.js";

interface StorageLike {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

interface PersistedComposerDraftFile {
  version: 1;
  scopes: Record<string, unknown>;
}

const STORAGE_KEY_PREFIX = "orvlet-chat-composer-drafts:v1:";
const ROOT_COMPOSER_DRAFT_SCOPE_ID = "__draft__";

function getBrowserStorage(): StorageLike | null {
  if (typeof window === "undefined") {
    return null;
  }

  try {
    return window.localStorage;
  } catch {
    return null;
  }
}

function getComposerDraftStorageKey(workspacePath: string, workspaceIdentity?: string) {
  const workspaceKey = workspaceIdentity?.trim() || workspacePath;
  return `${STORAGE_KEY_PREFIX}${encodeURIComponent(workspaceKey)}`;
}

function readPersistedDraftFile(
  storage: StorageLike | null,
  key: string,
): PersistedComposerDraftFile | null {
  let rawValue: string | null = null;
  try {
    rawValue = storage?.getItem(key) ?? null;
  } catch (error) {
    logger.warn("[chatComposerDraftStorage] to read composer Draft persistence failed", {
      error: error instanceof Error ? error.message : String(error),
      key,
    });
  }
  if (!rawValue) {
    return null;
  }

  try {
    const parsed = JSON.parse(rawValue) as Partial<PersistedComposerDraftFile>;
    if (parsed.version !== 1 || typeof parsed.scopes !== "object" || parsed.scopes === null) {
      return null;
    }
    return { version: 1, scopes: parsed.scopes };
  } catch {
    return null;
  }
}

export function clearPersistedComposerDraft(
  workspacePath: string,
  taskId: string | null,
  workspaceIdentity?: string,
  storage: StorageLike | null = getBrowserStorage(),
) {
  const key = getComposerDraftStorageKey(workspacePath, workspaceIdentity);
  const file = readPersistedDraftFile(storage, key);
  if (!file) {
    return;
  }
  delete file.scopes[taskId ?? ROOT_COMPOSER_DRAFT_SCOPE_ID];
  try {
    if (Object.keys(file.scopes).length === 0) {
      storage?.removeItem(key);
    } else {
      storage?.setItem(key, JSON.stringify(file));
    }
  } catch (error) {
    logger.warn("[chatComposerDraftStorage] clean up composer Draft persistence failed", {
      error: error instanceof Error ? error.message : String(error),
      key,
    });
  }
}
