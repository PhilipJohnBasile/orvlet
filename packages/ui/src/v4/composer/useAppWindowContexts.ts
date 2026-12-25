// Row 3151 (specs/appshots.md, "Include app text"): keeps the app-window texts an Appshot delivered
// to this composer. One capture at a time comes from the Appshot intake through the add event; the
// owner ref is the single synchronous source so a send reads exactly what the chips show.
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  APP_WINDOW_CONTEXT_ADD_TO_CHAT_EVENT,
  APP_WINDOW_CONTEXT_REMOVE_FROM_CHAT_EVENT,
  MAX_APP_WINDOW_CONTEXTS,
  createAppWindowContextId,
  isAppWindowContextPayload,
  isAppWindowContextRemovePayload,
  type AppWindowContextComposerAttachment,
} from "@/lib/appWindowContext.js";

interface UseAppWindowContextsOptions {
  listenAddToChatEvents?: boolean;
  scopeId?: string | null;
}

export interface UseAppWindowContextsResult {
  contexts: readonly AppWindowContextComposerAttachment[];
  hasContexts: boolean;
  removeContext: (id: string) => void;
  clearContexts: () => void;
  getContexts: () => readonly AppWindowContextComposerAttachment[];
  /** Draft stash (row 3139 pattern): restore the chips captured with the draft. */
  replaceContexts: (next: readonly AppWindowContextComposerAttachment[]) => void;
}

export function useAppWindowContexts({
  listenAddToChatEvents = true,
  scopeId = null,
}: UseAppWindowContextsOptions): UseAppWindowContextsResult {
  const scopeKey = String(scopeId);
  const owner = useRef<{ scopeKey: string; items: readonly AppWindowContextComposerAttachment[] }>(
    { scopeKey, items: [] },
  );
  const [revision, setRevision] = useState(0);
  if (owner.current.scopeKey !== scopeKey) owner.current = { scopeKey, items: [] };
  const publish = useCallback(() => setRevision((value) => value + 1), []);
  const commit = useCallback(
    (next: readonly AppWindowContextComposerAttachment[]) => {
      owner.current.items = next;
      publish();
    },
    [publish],
  );
  const removeContext = useCallback(
    (id: string) => commit(owner.current.items.filter((item) => item.id !== id)),
    [commit],
  );
  const clearContexts = useCallback(() => commit([]), [commit]);
  const getContexts = useCallback(() => owner.current.items, []);
  const replaceContexts = useCallback(
    (next: readonly AppWindowContextComposerAttachment[]) => commit(next.slice(0, MAX_APP_WINDOW_CONTEXTS)),
    [commit],
  );

  useEffect(() => {
    if (!listenAddToChatEvents || typeof window === "undefined") return;
    const handleAdd = (event: Event) => {
      if (owner.current.scopeKey !== scopeKey || event.type !== APP_WINDOW_CONTEXT_ADD_TO_CHAT_EVENT) return;
      const payload = (event as CustomEvent<unknown>).detail;
      if (!isAppWindowContextPayload(payload)) return;
      const attachment: AppWindowContextComposerAttachment = {
        ...payload,
        id: payload.id?.trim() || createAppWindowContextId(),
      };
      const items = owner.current.items;
      const existingIndex = items.findIndex((item) => item.id === attachment.id);
      if (existingIndex < 0) {
        if (items.length >= MAX_APP_WINDOW_CONTEXTS) return;
        commit([...items, attachment]);
      } else {
        const next = [...items];
        next[existingIndex] = attachment;
        commit(next);
      }
      event.preventDefault();
    };
    const handleRemove = (event: Event) => {
      if (
        owner.current.scopeKey !== scopeKey ||
        event.type !== APP_WINDOW_CONTEXT_REMOVE_FROM_CHAT_EVENT ||
        !isAppWindowContextRemovePayload((event as CustomEvent<unknown>).detail)
      ) {
        return;
      }
      removeContext((event as CustomEvent<{ id: string }>).detail.id);
    };
    window.addEventListener(APP_WINDOW_CONTEXT_ADD_TO_CHAT_EVENT, handleAdd);
    window.addEventListener(APP_WINDOW_CONTEXT_REMOVE_FROM_CHAT_EVENT, handleRemove);
    return () => {
      window.removeEventListener(APP_WINDOW_CONTEXT_ADD_TO_CHAT_EVENT, handleAdd);
      window.removeEventListener(APP_WINDOW_CONTEXT_REMOVE_FROM_CHAT_EVENT, handleRemove);
    };
  }, [commit, listenAddToChatEvents, removeContext, scopeKey]);

  return useMemo(() => {
    const contexts = owner.current.items;
    return {
      contexts,
      hasContexts: contexts.length > 0,
      removeContext,
      clearContexts,
      getContexts,
      replaceContexts,
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [clearContexts, getContexts, removeContext, replaceContexts, revision, scopeKey]);
}
