import { readWebElementComponentContext } from "@/lib/webElementComponentContext.js";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  WEB_ELEMENT_CONTEXT_ADD_TO_CHAT_EVENT,
  MAX_WEB_ELEMENT_CONTEXTS,
  isWebElementContextCurrent,
  WEB_ELEMENT_CONTEXT_REMOVE_FROM_CHAT_EVENT,
  createWebElementContextId,
  getWebElementContextWorkspaceKey,
  isWebElementContextAddToChatEvent,
  isWebElementContextPayload,
  isWebElementContextRemoveFromChatEvent,
  type WebElementContextComposerAttachment,
} from "@/lib/webElementContext.js";
import {
  WEB_ELEMENT_CONTEXT_REVALIDATION_MS,
  dispatchWebElementContextRevalidate,
} from "@/lib/webElementRevalidation.js";

interface WebElementContextRemovePayload {
  id: string;
  workspacePath: string;
  workspaceIdentity?: string;
}

interface UseWebElementContextsOptions {
  workspacePath: string;
  workspaceIdentity?: string;
  listenAddToChatEvents?: boolean;
  scopeId?: string | null;
}

interface UseWebElementContextsResult {
  contexts: readonly WebElementContextComposerAttachment[];
  hasContexts: boolean;
  removeContext: (id: string) => void;
  clearContexts: () => void;
  getContexts: () => readonly WebElementContextComposerAttachment[];
  /** Row 3139: restore stashed chips (captured snapshots; live-page liveness is not restored). */
  replaceContexts: (next: readonly WebElementContextComposerAttachment[]) => void;
}

function isRemovePayload(payload: unknown): payload is WebElementContextRemovePayload {
  const candidate = payload as WebElementContextRemovePayload;
  return (
    typeof payload === "object" &&
    payload !== null &&
    typeof candidate.id === "string" &&
    candidate.id.length > 0 &&
    typeof candidate.workspacePath === "string" &&
    candidate.workspacePath.length > 0 &&
    (candidate.workspaceIdentity === undefined || typeof candidate.workspaceIdentity === "string")
  );
}

function toComposerAttachment(payload: unknown): WebElementContextComposerAttachment | null {
  if (!isWebElementContextPayload(payload)) return null;
  return {
    ...payload,
    id: payload.id ?? createWebElementContextId(),
    component: readWebElementComponentContext(payload.component),
  };
}

export function useWebElementContexts({
  workspacePath,
  workspaceIdentity,
  listenAddToChatEvents = true,
  scopeId = null,
}: UseWebElementContextsOptions): UseWebElementContextsResult {
  const workspaceKey = getWebElementContextWorkspaceKey(workspacePath, workspaceIdentity);
  const scopeKey = JSON.stringify([workspaceKey, scopeId]);
  // This hook is the single synchronous attachment owner; React renders its revision projection.
  // An event receipt must reflect admission before its publisher removes any saved feedback.
  const owner = useRef<{ scopeKey: string; items: readonly WebElementContextComposerAttachment[] }>(
    { scopeKey, items: [] },
  );
  const [revision, setRevision] = useState(0);
  if (owner.current.scopeKey !== scopeKey) owner.current = { scopeKey, items: [] };
  const publish = useCallback(() => setRevision((value) => value + 1), []);
  const restoreGeneration = useRef(0);
  const clearRevalidation = useCallback(
    (id: string) => {
      const index = owner.current.items.findIndex((item) => item.id === id && item.revalidating);
      const found = index < 0 ? undefined : owner.current.items[index];
      if (!found) return;
      const next = [...owner.current.items];
      // Clearing leaves the attachment identical to the captured snapshot (no leftover flag).
      const { revalidating: _cleared, ...snapshot } = found;
      next[index] = snapshot;
      owner.current.items = next;
      publish();
    },
    [publish],
  );
  const removeContext = useCallback(
    (id: string) => {
      owner.current.items = owner.current.items.filter((item) => item.id !== id);
      publish();
    },
    [publish],
  );
  const clearContexts = useCallback(() => {
    owner.current.items = [];
    publish();
  }, [publish]);
  const getContexts = useCallback(
    () => owner.current.items.filter(isWebElementContextCurrent),
    [],
  );
  const replaceContexts = useCallback(
    (next: readonly WebElementContextComposerAttachment[]) => {
      // Row 3139: a restored picked element is re-picked against the live page while its chip is
      // dashed. A live tab settles it through the add event (same id, fresh snapshot); with no live
      // page the dashed state ends when the revalidation window passes and the captured snapshot stays.
      const generation = restoreGeneration.current + 1;
      restoreGeneration.current = generation;
      const items = next
        .slice(0, MAX_WEB_ELEMENT_CONTEXTS)
        .map((item) => (item.selector ? { ...item, revalidating: true } : item));
      owner.current.items = items;
      publish();
      if (typeof window === "undefined") return;
      for (const item of items) {
        if (!item.selector) continue;
        dispatchWebElementContextRevalidate({
          id: item.id,
          selector: item.selector,
          pageUrl: item.pageUrl,
          workspacePath: item.workspacePath,
          ...(item.workspaceIdentity ? { workspaceIdentity: item.workspaceIdentity } : {}),
        });
        window.setTimeout(() => {
          if (restoreGeneration.current !== generation) return;
          clearRevalidation(item.id);
        }, WEB_ELEMENT_CONTEXT_REVALIDATION_MS);
      }
    },
    [clearRevalidation, publish],
  );

  useEffect(() => {
    if (!listenAddToChatEvents || typeof window === "undefined") return;
    const handleAdd = (event: Event) => {
      if (owner.current.scopeKey !== scopeKey || !isWebElementContextAddToChatEvent(event)) return;
      const attachment = toComposerAttachment(event.detail);
      if (
        !attachment ||
        !isWebElementContextCurrent(attachment) ||
        getWebElementContextWorkspaceKey(attachment.workspacePath, attachment.workspaceIdentity) !==
          workspaceKey
      )
        return;
      const items = owner.current.items.filter(isWebElementContextCurrent);
      const existingIndex = items.findIndex((item) => item.id === attachment.id);
      if (existingIndex < 0) {
        if (items.length >= MAX_WEB_ELEMENT_CONTEXTS) return;
        owner.current.items = [...items, attachment];
      } else {
        const next = [...items];
        next[existingIndex] = attachment;
        owner.current.items = next;
      }
      event.preventDefault();
      publish();
    };
    const handleRemove = (event: Event) => {
      if (
        owner.current.scopeKey !== scopeKey ||
        !isWebElementContextRemoveFromChatEvent(event) ||
        !isRemovePayload(event.detail)
      )
        return;
      if (
        getWebElementContextWorkspaceKey(
          event.detail.workspacePath,
          event.detail.workspaceIdentity,
        ) !== workspaceKey
      )
        return;
      event.preventDefault();
      removeContext(event.detail.id);
    };
    window.addEventListener(WEB_ELEMENT_CONTEXT_ADD_TO_CHAT_EVENT, handleAdd);
    window.addEventListener(WEB_ELEMENT_CONTEXT_REMOVE_FROM_CHAT_EVENT, handleRemove);
    return () => {
      window.removeEventListener(WEB_ELEMENT_CONTEXT_ADD_TO_CHAT_EVENT, handleAdd);
      window.removeEventListener(WEB_ELEMENT_CONTEXT_REMOVE_FROM_CHAT_EVENT, handleRemove);
    };
  }, [listenAddToChatEvents, publish, removeContext, scopeKey, workspaceKey]);

  return useMemo(() => {
    const contexts = owner.current.items.filter(isWebElementContextCurrent);
    return { contexts, hasContexts: contexts.length > 0, removeContext, clearContexts, getContexts, replaceContexts };
  }, [clearContexts, getContexts, removeContext, replaceContexts, revision, scopeKey]);
}
