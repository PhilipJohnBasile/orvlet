// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Unified auxiliary-thread viewer header wrapping side chats, subagents, and linked tasks
// in the side pane with tab switching, parent-thread back-link, and ask-first `@side-chat`
// "Add to chat" chip handoff (specs/composer-and-thread-ergonomics.md).

import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowLeftIcon,
  BotIcon,
  GitBranchIcon,
  MessageSquarePlusIcon,
  MessageSquareQuoteIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import { cn } from "@/components/lib/utils.js";
import {
  createSideChatReferenceAttachment,
  normalizeSideChatWorkspaceKey,
  registerActiveSideChat,
  requestAddSideChatReference,
  unregisterActiveSideChat,
} from "@/lib/sideChatReference.js";

import {
  findMatchesAcrossBlocks,
  OPEN_AUX_THREAD_FIND,
  STEP_AUX_THREAD_FIND,
} from "./auxThreadFind.js";
import {
  isAppleKeyboardPlatform,
  matchesCtrlShortcut,
  matchesPrimaryShortcut,
} from "@/lib/keyboardShortcuts.js";

export type AuxThreadKind = "side-chat" | "subagent" | "linked-task";

export interface AuxThreadTabSummary {
  id: string;
  kind: AuxThreadKind;
  title: string;
  sessionId?: string;
}

export interface UnifiedAuxThreadViewerProps {
  kind: AuxThreadKind;
  activeTabId: string;
  title: string;
  workspacePath: string;
  workspaceIdentity?: string;
  parentSessionId?: string | null;
  childSessionId?: string;
  /** Optional bounded summary text for side-chat "Add to chat" reference chips. */
  summaryText?: string;
  auxTabs?: readonly AuxThreadTabSummary[];
  onSelectAuxTab?: (tabId: string) => void;
  onReturnToParentThread?: (parentSessionId: string) => void;
  children: ReactNode;
  className?: string;
}

const KIND_LABELS: Record<AuxThreadKind, string> = {
  "side-chat": "Side chat",
  subagent: "Subagent",
  "linked-task": "Linked task",
};

function KindIcon({ kind }: { kind: AuxThreadKind }) {
  if (kind === "side-chat") {
    return <MessageSquareQuoteIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />;
  }
  if (kind === "subagent") {
    return <BotIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />;
  }
  return <GitBranchIcon className="size-3.5 shrink-0 text-foreground-subtle" aria-hidden="true" />;
}

export const UnifiedAuxThreadViewer = memo(function UnifiedAuxThreadViewer({
  kind,
  activeTabId,
  title,
  workspacePath,
  workspaceIdentity,
  parentSessionId,
  childSessionId,
  summaryText,
  auxTabs = [],
  onSelectAuxTab,
  onReturnToParentThread,
  children,
  className,
}: UnifiedAuxThreadViewerProps) {
  const rootRef = useRef<HTMLDivElement>(null);
  const contentRef = useRef<HTMLDivElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const returnFocus = useRef<HTMLElement | null>(null);
  const [findOpen, setFindOpen] = useState(false);
  const [query, setQuery] = useState("");
  const [matches, setMatches] = useState<Range[]>([]);
  const [matchIndex, setMatchIndex] = useState(0);

  const openFind = useCallback(() => {
    const focused = document.activeElement;
    if (!findOpen && focused instanceof HTMLElement) returnFocus.current = focused;
    setFindOpen(true);
    inputRef.current?.select();
  }, [findOpen]);

  const stepMatch = useCallback((direction: number) => {
    setMatchIndex((current) =>
      matches.length ? (current + direction + matches.length) % matches.length : 0,
    );
  }, [matches.length]);

  useEffect(() => {
    const viewer = rootRef.current;
    if (kind !== "side-chat" || !viewer) return;
    const onFind = (event: Event) => {
      event.preventDefault();
      openFind();
    };
    const onStep = (event: Event) => {
      if (!findOpen) return;
      event.preventDefault();
      const direction = (event as CustomEvent<{ direction?: "next" | "previous" }>).detail
        ?.direction;
      stepMatch(direction === "previous" ? -1 : 1);
    };
    viewer.addEventListener(OPEN_AUX_THREAD_FIND, onFind);
    viewer.addEventListener(STEP_AUX_THREAD_FIND, onStep);
    return () => {
      viewer.removeEventListener(OPEN_AUX_THREAD_FIND, onFind);
      viewer.removeEventListener(STEP_AUX_THREAD_FIND, onStep);
    };
  }, [findOpen, kind, openFind, stepMatch]);

  const closeFind = () => {
    setFindOpen(false);
    setQuery("");
    (returnFocus.current?.isConnected ? returnFocus.current : rootRef.current)?.focus();
  };
  useEffect(() => {
    if (findOpen) inputRef.current?.focus();
  }, [findOpen]);

  useEffect(() => {
    const content = contentRef.current;
    if (!findOpen || !content) return;
    setMatchIndex(0);
    const update = () => setMatches(findMatchesAcrossBlocks(content, query));
    update();
    const observer = new MutationObserver(update);
    observer.observe(content, { childList: true, subtree: true, characterData: true });
    return () => observer.disconnect();
  }, [activeTabId, findOpen, query]);

  const activeMatch = matches[matchIndex % matches.length];
  useEffect(() => {
    if (!findOpen || !activeMatch) return;
    activeMatch.startContainer.parentElement?.scrollIntoView?.({ block: "nearest" });
    const highlights = globalThis.CSS?.highlights;
    if (!highlights) return;
    const name = "orvlet-aux-thread-find";
    const highlight = highlights.get(name) ?? new Highlight();
    highlight.add(activeMatch);
    highlights.set(name, highlight);
    return () => {
      highlight.delete(activeMatch);
      if (highlight.size === 0) highlights.delete(name);
    };
  }, [activeMatch, findOpen]);

  const workspaceKey = normalizeSideChatWorkspaceKey(workspacePath, workspaceIdentity);
  const resolvedSummary = useMemo(
    () => (summaryText?.trim() || `Discussion in side chat "${title}"`),
    [summaryText, title],
  );

  // Register active side chats in the workspace-scoped registry so `@side-chat` in the main composer sees them.
  useEffect(() => {
    if (kind !== "side-chat" || !childSessionId || !parentSessionId) return;
    registerActiveSideChat({
      workspaceKey,
      parentSessionId,
      childSessionId,
      title,
      summary: resolvedSummary,
    });
    return () => {
      unregisterActiveSideChat(workspaceKey, childSessionId);
    };
  }, [childSessionId, kind, parentSessionId, resolvedSummary, title, workspaceKey]);

  const handleAddToChat = useCallback(() => {
    if (kind !== "side-chat" || !childSessionId || !parentSessionId) return;
    // Ask-first invariant (rows 3199/3207): inserts a chip into the parent composer draft; NEVER sends.
    requestAddSideChatReference(
      createSideChatReferenceAttachment({
        workspacePath,
        ...(workspaceIdentity ? { workspaceIdentity } : {}),
        parentSessionId,
        childSessionId,
        title,
        summary: resolvedSummary,
      }),
    );
  }, [childSessionId, kind, parentSessionId, resolvedSummary, title, workspaceIdentity, workspacePath]);

  const handleBackToParent = useCallback(() => {
    if (!parentSessionId) return;
    onReturnToParentThread?.(parentSessionId);
  }, [onReturnToParentThread, parentSessionId]);

  const showSwitcher = auxTabs.length > 1 && Boolean(onSelectAuxTab);

  return (
    <div
      ref={rootRef}
      tabIndex={kind === "side-chat" ? -1 : undefined}
      onKeyDownCapture={(event) => {
        if (kind !== "side-chat" || event.defaultPrevented) return;
        if (matchesPrimaryShortcut(event, "f") || matchesCtrlShortcut(event, "f")) {
          event.preventDefault();
          event.stopPropagation();
          openFind();
        } else if (
          findOpen &&
          event.shiftKey &&
          !event.altKey &&
          (isAppleKeyboardPlatform()
            ? event.metaKey && !event.ctrlKey
            : event.ctrlKey && !event.metaKey) &&
          (event.key.toLowerCase() === "g" || event.code === "KeyG")
        ) {
          event.preventDefault();
          event.stopPropagation();
          stepMatch(-1);
        } else if (findOpen && matchesPrimaryShortcut(event, "g")) {
          event.preventDefault();
          event.stopPropagation();
          stepMatch(1);
        } else if (findOpen && event.key === "Escape") {
          event.preventDefault();
          event.stopPropagation();
          closeFind();
        }
      }}
      data-testid="unified-aux-thread-viewer"
      data-aux-kind={kind}
      className={cn("flex h-full min-h-0 flex-col bg-background", className)}
    >
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-3 py-1.5">
        <div className="flex min-w-0 items-center gap-2">
          {parentSessionId && onReturnToParentThread ? (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              onClick={handleBackToParent}
              data-testid="aux-viewer-back-to-parent"
              className="h-7 gap-1 px-2 text-ui-xs text-foreground-subtle hover:text-foreground"
            >
              <ArrowLeftIcon className="size-3.5" aria-hidden="true" />
              <span>Parent thread</span>
            </Button>
          ) : null}
          <span className="inline-flex items-center gap-1 rounded-md bg-surface px-1.5 py-0.5 text-ui-xs font-medium text-foreground-subtle">
            <KindIcon kind={kind} />
            {KIND_LABELS[kind]}
          </span>
          <span className="truncate text-ui-sm font-medium text-foreground" title={title}>
            {title}
          </span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {kind === "side-chat" && childSessionId && parentSessionId ? (
            <Button
              type="button"
              variant="outline"
              size="sm"
              onClick={handleAddToChat}
              data-testid="aux-viewer-add-to-chat"
              className="h-7 gap-1.5 px-2 text-ui-xs"
            >
              <MessageSquarePlusIcon className="size-3.5" aria-hidden="true" />
              <span>Add to chat</span>
            </Button>
          ) : null}
        </div>
      </div>

      {showSwitcher ? (
        <div
          role="tablist"
          aria-label="Auxiliary threads"
          data-testid="aux-viewer-tab-switcher"
          className="flex items-center gap-1 overflow-x-auto border-b border-border/70 bg-surface-subtle px-2 py-1"
        >
          {auxTabs.map((item) => {
            const selected = item.id === activeTabId;
            return (
              <button
                key={item.id}
                type="button"
                role="tab"
                aria-selected={selected}
                data-testid={`aux-tab-${item.id}`}
                onClick={() => onSelectAuxTab?.(item.id)}
                className={cn(
                  "inline-flex max-w-[180px] shrink-0 items-center gap-1.5 rounded-md px-2 py-1 text-ui-xs transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring",
                  selected
                    ? "bg-background font-medium text-foreground shadow-xs"
                    : "text-foreground-subtle hover:bg-surface-hover hover:text-foreground",
                )}
              >
                <KindIcon kind={item.kind} />
                <span className="truncate">{item.title}</span>
              </button>
            );
          })}
        </div>
      ) : null}

      {findOpen && (
        <div role="search" aria-label="Find in side chat" className="flex flex-wrap items-center gap-1 border-b border-border px-2 py-1 text-ui-xs">
          <input
            ref={inputRef}
            aria-label="Find in side chat"
            placeholder="Find in side chat"
            className="min-w-0 flex-1 rounded border border-border bg-background px-2 py-1"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key !== "Enter") return;
              event.preventDefault();
              event.stopPropagation();
              stepMatch(event.shiftKey ? -1 : 1);
            }}
          />
          <span aria-live="polite">{activeMatch ? (matchIndex % matches.length) + 1 : 0} of {matches.length}</span>
          <Button size="xs" variant="ghost" disabled={!activeMatch} onClick={() => stepMatch(-1)}>Previous</Button>
          <Button size="xs" variant="ghost" disabled={!activeMatch} onClick={() => stepMatch(1)}>Next</Button>
          <Button size="xs" variant="ghost" onClick={closeFind}>Close</Button>
        </div>
      )}
      <div ref={contentRef} className="min-h-0 flex-1 overflow-hidden">{children}</div>
    </div>
  );
});
