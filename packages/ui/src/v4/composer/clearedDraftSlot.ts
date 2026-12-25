// The cleared-draft slot (specs/composer-v508-draft-history-quote-paste.md, row 1649): one unsent
// draft per (workspace key, task scope) in this window's memory. Never persisted, never sent.

export interface ClearedDraft<Attachment = unknown> {
  /** The editor state (text with its mention chips) when available, else plain text. */
  editorStateJson?: string;
  text: string;
  /** In-memory attachment entries as they were (pasted images come back without a re-read). */
  attachments: readonly Attachment[];
}

const slots = new Map<string, ClearedDraft>();

export function clearedDraftSlotKey(workspaceKey: string, scopeId: string | null): string {
  return `${workspaceKey}\u0000${scopeId ?? "__draft__"}`;
}

/** Saves a non-empty draft; an empty one leaves the slot as it was. */
export function saveClearedDraft(key: string, draft: ClearedDraft): boolean {
  if (!draft.text.trim() && draft.attachments.length === 0) return false;
  slots.set(key, { ...draft, attachments: [...draft.attachments] });
  return true;
}

/** Takes the slot (it is emptied). */
export function takeClearedDraft<Attachment = unknown>(key: string): ClearedDraft<Attachment> | undefined {
  const draft = slots.get(key) as ClearedDraft<Attachment> | undefined;
  slots.delete(key);
  return draft;
}

export function hasClearedDraft(key: string): boolean {
  return slots.has(key);
}

export function discardClearedDraft(key: string): void {
  slots.delete(key);
}

/** A task closed (row 1649): its slot goes; other tasks and the new-task draft keep theirs. */
export function discardClearedDraftForTask(workspaceKey: string, taskId: string): void {
  slots.delete(clearedDraftSlotKey(workspaceKey, taskId));
}

interface TaskTabLike {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

interface TaskTabsStoreLike {
  getState(): { tabs: readonly TaskTabLike[] };
  subscribe(listener: (state: { tabs: readonly TaskTabLike[] }, previous: { tabs: readonly TaskTabLike[] }) => void): () => void;
}

/**
 * A task closes when its tab leaves the window's session tab strip: closed by the user, trimmed by
 * the tab limit, or forgotten after archive or delete (specs/composer-v508-draft-history-quote-paste.md).
 */
export function watchTaskCloseForClearedDrafts(store: TaskTabsStoreLike): () => void {
  const keyOf = (tab: TaskTabLike) => `${tab.workspaceIdentity?.trim() || tab.workspacePath}\u0000${tab.taskId}`;
  return store.subscribe((state, previous) => {
    if (state.tabs === previous.tabs) return;
    const open = new Set(state.tabs.map(keyOf));
    for (const tab of previous.tabs) {
      if (!open.has(keyOf(tab))) {
        discardClearedDraftForTask(tab.workspaceIdentity?.trim() || tab.workspacePath, tab.taskId);
      }
    }
  });
}

const RESTORE_EVENT = "orvlet:restore-cleared-draft";

interface RestoreRequestDetail {
  handled: boolean;
  refusal?: string;
}

/**
 * Edit ▸ Restore Cleared Draft: asks the focused composer to restore its slot. Returns whether a
 * composer answered and, when it refused, why.
 */
export function requestRestoreClearedDraft(): RestoreRequestDetail {
  const detail: RestoreRequestDetail = { handled: false };
  window.dispatchEvent(new CustomEvent(RESTORE_EVENT, { detail }));
  return detail;
}

/** A composer listens while it has focus (or is the window's only composer). */
export function onRestoreClearedDraftRequest(listener: (detail: RestoreRequestDetail) => void): () => void {
  const handle = (event: Event) => {
    if (event instanceof CustomEvent) listener(event.detail as RestoreRequestDetail);
  };
  window.addEventListener(RESTORE_EVENT, handle);
  return () => window.removeEventListener(RESTORE_EVENT, handle);
}
