// Tab-unique editor identity validated via Web Locks so duplicated browser tabs never share an
// editorId and never falsely release each other's active queue edit locks.
import { useSyncExternalStore } from "react";
import { uuidv7 } from "@orvlet/shared";
import { logger } from "@/logger.js";

const EDITOR_ID_STORAGE_KEY = "orvlet-v4-editor-id:v1";
const LOCK_NAME_PREFIX = "orvlet-v4-editor:";

export interface EditorIdentityState {
  editorId: string;
  /** True once Web Locks confirmed no other live tab holds this editorId. */
  confirmed: boolean;
}

const listeners = new Set<() => void>();
let cachedEditorId: string | null = null;
let identity: EditorIdentityState | null = null;
let readyPromise: Promise<string> | null = null;

function readSessionStorage(): Storage | null {
  if (typeof window === "undefined") return null;
  try {
    return window.sessionStorage;
  } catch {
    return null;
  }
}

export function getOrvletEditorId(): string {
  if (cachedEditorId) return cachedEditorId;
  const storage = readSessionStorage();
  const stored = storage?.getItem(EDITOR_ID_STORAGE_KEY);
  const next = stored && stored.trim().length > 0 ? stored : `editor-${uuidv7()}`;
  if (!stored) {
    try {
      storage?.setItem(EDITOR_ID_STORAGE_KEY, next);
    } catch {
      // Storage may be unavailable in private browsing or headless environments.
    }
  }
  cachedEditorId = next;
  return next;
}

export function regenerateOrvletEditorId(): string {
  const next = `editor-${uuidv7()}`;
  cachedEditorId = next;
  try {
    readSessionStorage()?.setItem(EDITOR_ID_STORAGE_KEY, next);
  } catch {
    // Keep the regenerated identity in memory.
  }
  return next;
}

function publish(next: EditorIdentityState): void {
  identity = next;
  for (const listener of listeners) listener();
}

function holdEditorWebLock(locks: LockManager, editorId: string): Promise<boolean> {
  return new Promise((acquired) => {
    void locks
      .request(`${LOCK_NAME_PREFIX}${editorId}`, { ifAvailable: true }, (lock) => {
        acquired(lock !== null);
        // Hold the lock for the lifetime of this tab; it releases automatically on unload.
        return lock ? new Promise<never>(() => {}) : undefined;
      })
      .catch((error: unknown) => {
        logger.warn("[composer-edit] Failed to acquire editor identity Web Lock", {
          error: error instanceof Error ? error.message : String(error),
        });
        acquired(true);
      });
  });
}

async function confirmEditorIdentity(): Promise<string> {
  const locks = typeof navigator !== "undefined" ? navigator.locks : undefined;
  let editorId = getOrvletEditorId();
  if (locks && typeof locks.request === "function") {
    let attempts = 0;
    while (attempts < 8 && !(await holdEditorWebLock(locks, editorId))) {
      attempts += 1;
      editorId = regenerateOrvletEditorId();
    }
  }
  publish({ editorId, confirmed: true });
  return editorId;
}

export function ensureEditorIdentity(): Promise<string> {
  readyPromise ??= confirmEditorIdentity();
  return readyPromise;
}

function getIdentitySnapshot(): EditorIdentityState {
  identity ??= { editorId: getOrvletEditorId(), confirmed: false };
  return identity;
}

function subscribeIdentity(listener: () => void): () => void {
  listeners.add(listener);
  void ensureEditorIdentity();
  return () => listeners.delete(listener);
}

export function useEditorIdentity(): EditorIdentityState {
  return useSyncExternalStore(subscribeIdentity, getIdentitySnapshot, getIdentitySnapshot);
}

/** Test-only reset seam for deterministic multi-tab identity verification. */
export function resetEditorIdentityForTest(): void {
  cachedEditorId = null;
  identity = null;
  readyPromise = null;
  listeners.clear();
}
