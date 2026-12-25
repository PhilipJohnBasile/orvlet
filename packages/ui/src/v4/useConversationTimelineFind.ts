import { useEffect, useMemo, useRef, useState } from "react";
import type { ConversationRow, SessionPhase } from "@orvlet/shared/orvlet-protocol-v4";
import {
  applyConversationFindHighlights,
  applySearchResultHighlight,
  clearConversationFindHighlights,
  clearSearchResultHighlight,
  getMountedMatchElement,
  isConversationFindToolCardMounted,
  requestConversationFindReveal,
  scrollConversationFindRangeIntoView,
} from "@/v4/conversationFindHighlightDom.js";
import {
  buildConversationFindIndex,
  findConversationMatchIndexByKey,
  getConversationFindMatchKey,
  resolveConversationFindActiveIndex,
  resolveSearchResultHighlightMatch,
  type ConversationFindMatchKey,
} from "@/v4/conversationFindIndex.js";
import type { ConversationTurnRenderUnit } from "@/v4/conversationTurnRenderUnits.js";
import type {
  ChatSearchResultHighlightRequest,
  ConversationFindMatchState,
} from "@/v4/legacyChatViewTypes.js";
import { useAssistantCodeCommentFeatureEnabled } from "@/AssistantCodeCommentFeatureProvider.js";

import { useConversationFindIndex, usePendingFindTools } from "./useConversationFindIndex.js";
import { renderConversationFindToolExcerpt } from "./ConversationFindToolExcerpt.js";

const FIND_AUTO_LOAD_ROW_LIMIT = 1200;
/** Reveal steps per tool-call match: work section, group card, the call's own card. */
const FIND_REVEAL_MAX_STEPS = 3;
const SEARCH_RESULT_HIGHLIGHT_DURATION_MS = 3000;

interface UseConversationTimelineFindOptions {
  rootRef: React.RefObject<HTMLElement | null>;
  renderUnits: readonly ConversationTurnRenderUnit[];
  rows: readonly ConversationRow[];
  mountedRowsKey: string;
  canLoadOlder: boolean;
  loadingOlder: boolean;
  onLoadOlder?: () => Promise<void> | void;
  sessionPhase?: SessionPhase;
  conversationFindQuery: string;
  conversationFindActiveIndex: number;
  conversationFindNavigationRequestId: number;
  onConversationFindMatchStateChange?: (state: ConversationFindMatchState) => void;
  searchResultHighlightRequest?: ChatSearchResultHighlightRequest | null;
  onSearchResultHighlightDone?: (requestId: number) => void;
  scrollToUnit: (unitIndex: number) => void;
}

function normalizeSearchResultSnippet(text: string): string {
  return text
    .replace(/^\.{3}/, "")
    .replace(/\.{3}$/, "")
    .replace(/\s+/g, " ")
    .trim();
}

function sourceTextContainsSnippet(sourceText: string, snippet: string): boolean {
  const normalizedSnippet = normalizeSearchResultSnippet(snippet).toLocaleLowerCase();
  if (!normalizedSnippet) {
    return false;
  }
  return normalizeSearchResultSnippet(sourceText).toLocaleLowerCase().includes(normalizedSnippet);
}

export function useConversationTimelineFind({
  rootRef,
  renderUnits,
  rows,
  mountedRowsKey,
  canLoadOlder,
  loadingOlder,
  onLoadOlder,
  sessionPhase,
  conversationFindQuery,
  conversationFindActiveIndex,
  conversationFindNavigationRequestId,
  onConversationFindMatchStateChange,
  searchResultHighlightRequest,
  onSearchResultHighlightDone,
  scrollToUnit,
}: UseConversationTimelineFindOptions) {
  const codeCommentCardsEnabled = useAssistantCodeCommentFeatureEnabled();
  const findStable = sessionPhase !== "running" && sessionPhase !== "prewarming";
  const [selection, setSelection] = useState<{
    query: string; requested: number; reported: number; key: ConversationFindMatchKey | null;
  }>({ query: "", requested: -1, reported: -1, key: null });
  const pending = usePendingFindTools(
    renderUnits,
    Boolean(conversationFindQuery.trim() || (findStable && searchResultHighlightRequest?.query.trim())),
  );
  const conversationFindIndex = useConversationFindIndex(
    renderUnits, conversationFindQuery, codeCommentCardsEnabled, pending,
    selection.key?.rowKind === "toolCall" ? selection.key.rowId : undefined,
  );
  const searchResultFindIndex = useMemo(
    () =>
      !pending && findStable && searchResultHighlightRequest
        ? buildConversationFindIndex(renderUnits, searchResultHighlightRequest.query, {
            projectAssistantCodeComments: codeCommentCardsEnabled,
          })
        : buildConversationFindIndex([], ""),
    [codeCommentCardsEnabled, findStable, pending, renderUnits, searchResultHighlightRequest],
  );
  // Resolve by identity during render so a prepend never reveals the old numeric slot for a frame.
  const rebased = selection.query === conversationFindIndex.query &&
    (selection.requested === conversationFindActiveIndex || selection.reported === conversationFindActiveIndex)
    ? findConversationMatchIndexByKey(conversationFindIndex, selection.key)
    : -1;
  const resolvedFindActiveIndex = rebased >= 0 ? rebased :
    resolveConversationFindActiveIndex(conversationFindIndex, conversationFindActiveIndex);
  const lastFindScrollKeyRef = useRef("");
  const lastFindHighlightScrollKeyRef = useRef("");
  // A tool-call match whose hit is not visible: ask whatever holds it (collapsed work section, group card,
  // the call's own card) to open, one step per pass and at most FIND_REVEAL_MAX_STEPS per match, then re-run
  // the highlight pass so the hit is highlighted and scrolled to.
  const findRevealStepsRef = useRef<{ key: string; steps: number }>({ key: "", steps: 0 });
  const [findRevealTick, setFindRevealTick] = useState(0);
  const lastFindAutoLoadAttemptRef = useRef("");
  const lastSearchResultAutoLoadAttemptRef = useRef("");
  const searchResultAppliedRequestRef = useRef<number | null>(null);
  const searchResultScrollRequestRef = useRef<number | null>(null);
  const searchResultCleanupTimerRef = useRef<number | undefined>(undefined);
  const activeFindMatch =
    resolvedFindActiveIndex >= 0
      ? (conversationFindIndex.matches[resolvedFindActiveIndex] ?? null)
      : null;

  const revealController = useRef<AbortController | null>(null);
  const [excerpt, setExcerpt] = useState<{ card: HTMLElement; key: string } | null>(null);
  const highlightScrollKey = `${conversationFindNavigationRequestId}:${conversationFindIndex.query}:${activeFindMatch?.rowId ?? "none"}:${activeFindMatch?.rowMatchIndex ?? -1}:${activeFindMatch?.toolCallId ?? ""}`;
  useEffect(() => {
    const controller = new AbortController();
    revealController.current = controller;
    setExcerpt(null);
    return () => controller.abort();
  }, [activeFindMatch?.rowId, activeFindMatch?.toolCallId, conversationFindIndex.query]);

  useEffect(() => {
    const { query, matchCount } = conversationFindIndex;
    if (pending && query && !matchCount) {
      onConversationFindMatchStateChange?.({ matchCount: 0, searching: true });
      return;
    }
    if (!query) {
      lastFindScrollKeyRef.current = "";
      lastFindHighlightScrollKeyRef.current = "";
      clearConversationFindHighlights();
    }
    const key = getConversationFindMatchKey(activeFindMatch);
    setSelection((prior) =>
      prior.query === query && prior.requested === conversationFindActiveIndex && prior.reported === resolvedFindActiveIndex &&
        prior.key?.rowId === key?.rowId && prior.key?.rowKind === key?.rowKind &&
        prior.key?.rowMatchIndex === key?.rowMatchIndex
        ? prior
        : { query, requested: conversationFindActiveIndex, reported: resolvedFindActiveIndex, key });
    onConversationFindMatchStateChange?.({ matchCount, activeIndex: resolvedFindActiveIndex });
  }, [activeFindMatch, conversationFindActiveIndex, conversationFindIndex, pending, resolvedFindActiveIndex, onConversationFindMatchStateChange]);

  useEffect(() => {
    if (
      !findStable ||
      !conversationFindIndex.query ||
      !canLoadOlder ||
      loadingOlder ||
      rows.length >= FIND_AUTO_LOAD_ROW_LIMIT
    ) {
      return;
    }
    const attemptKey = `${conversationFindIndex.query}:${rows[0]?.rowId ?? "none"}:${rows.length}`;
    if (lastFindAutoLoadAttemptRef.current === attemptKey) {
      return;
    }
    lastFindAutoLoadAttemptRef.current = attemptKey;
    void onLoadOlder?.();
  }, [canLoadOlder, conversationFindIndex.query, findStable, loadingOlder, onLoadOlder, rows]);

  useEffect(() => {
    if (!conversationFindIndex.query || !activeFindMatch) {
      return;
    }
    const scrollKey = `${conversationFindIndex.query}:${activeFindMatch.rowId}:${activeFindMatch.rowMatchIndex}:${activeFindMatch.unitIndex}`;
    if (lastFindScrollKeyRef.current === scrollKey) {
      return;
    }
    lastFindScrollKeyRef.current = scrollKey;
    scrollToUnit(activeFindMatch.unitIndex);
  }, [activeFindMatch, conversationFindIndex.query, scrollToUnit]);

  useEffect(() => {
    const root = rootRef.current;
    if (!root || !conversationFindIndex.query) {
      clearConversationFindHighlights();
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const { activeRange, activeExact } = applyConversationFindHighlights({
        root,
        query: conversationFindQuery,
        matches: conversationFindIndex.matches,
        activeMatch: activeFindMatch,
      });
      const needsReveal =
        activeFindMatch?.rowKind === "toolCall" &&
        (!activeExact || !isConversationFindToolCardMounted(root, activeFindMatch));
      if (needsReveal && activeFindMatch) {
        const steps = findRevealStepsRef.current;
        if (steps.key !== highlightScrollKey) {
          findRevealStepsRef.current = { key: highlightScrollKey, steps: 0 };
        }
        // Only a handled request counts: a section that is not mounted yet (virtualized) is asked again on
        // the next pass after it mounts.
        if (
          findRevealStepsRef.current.steps < FIND_REVEAL_MAX_STEPS &&
          revealController.current &&
          requestConversationFindReveal({
            rowId: activeFindMatch.rowId,
            ...(activeFindMatch.toolCallId ? { toolCallId: activeFindMatch.toolCallId } : {}),
          }, { root, signal: revealController.current.signal })
        ) {
          findRevealStepsRef.current = {
            key: highlightScrollKey,
            steps: findRevealStepsRef.current.steps + 1,
          };
          setFindRevealTick((tick) => tick + 1);
          return;
        }
        if (isConversationFindToolCardMounted(root, activeFindMatch)) {
          const card = getMountedMatchElement(root, activeFindMatch);
          if (card && (excerpt?.card !== card || excerpt.key !== highlightScrollKey)) {
            setExcerpt({ card, key: highlightScrollKey });
            return;
          }
        }
      }
      if (activeRange && lastFindHighlightScrollKeyRef.current !== highlightScrollKey) {
        lastFindHighlightScrollKeyRef.current = highlightScrollKey;
        scrollConversationFindRangeIntoView(activeRange);
      }
    });

    return () => window.cancelAnimationFrame(frame);
  }, [
    activeFindMatch,
    conversationFindIndex,
    conversationFindQuery,
    conversationFindNavigationRequestId,
    findRevealTick,
    excerpt,
    highlightScrollKey,
    mountedRowsKey,
    rootRef,
  ]);

  useEffect(() => {
    const request = searchResultHighlightRequest;
    if (
      !request ||
      pending ||
      !findStable ||
      !canLoadOlder ||
      loadingOlder ||
      rows.length >= FIND_AUTO_LOAD_ROW_LIMIT
    ) {
      return;
    }
    const snippet = request.snippet?.trim();
    const shouldLoadMore = snippet
      ? !searchResultFindIndex.matches.some((match) =>
          sourceTextContainsSnippet(match.sourceText, snippet),
        )
      : searchResultFindIndex.matchCount === 0;
    if (shouldLoadMore) {
      const attemptKey = `${request.requestId}:${rows[0]?.rowId ?? "none"}:${rows.length}`;
      if (lastSearchResultAutoLoadAttemptRef.current === attemptKey) {
        return;
      }
      lastSearchResultAutoLoadAttemptRef.current = attemptKey;
      void onLoadOlder?.();
    }
  }, [
    canLoadOlder,
    findStable,
    loadingOlder,
    onLoadOlder,
    rows,
    pending,
    searchResultFindIndex,
    searchResultHighlightRequest,
  ]);

  useEffect(() => {
    const request = searchResultHighlightRequest;
    if (!request || !findStable || pending) {
      clearSearchResultHighlight();
      searchResultAppliedRequestRef.current = null;
      searchResultScrollRequestRef.current = null;
      if (searchResultCleanupTimerRef.current !== undefined) {
        window.clearTimeout(searchResultCleanupTimerRef.current);
        searchResultCleanupTimerRef.current = undefined;
      }
      return;
    }

    const match = resolveSearchResultHighlightMatch(searchResultFindIndex, request);
    const snippet = request.snippet?.trim();
    const snippetFound = snippet
      ? searchResultFindIndex.matches.some((candidate) =>
          sourceTextContainsSnippet(candidate.sourceText, snippet),
        )
      : true;
    const canStillLoad = canLoadOlder && rows.length < FIND_AUTO_LOAD_ROW_LIMIT && !loadingOlder;
    if (snippet && !snippetFound && (canStillLoad || loadingOlder)) {
      return;
    }
    if (!match) {
      if (!canStillLoad) {
        onSearchResultHighlightDone?.(request.requestId);
      }
      return;
    }

    if (searchResultScrollRequestRef.current !== request.requestId) {
      searchResultScrollRequestRef.current = request.requestId;
      scrollToUnit(match.unitIndex);
    }

    if (searchResultAppliedRequestRef.current === request.requestId) {
      return;
    }

    const frame = window.requestAnimationFrame(() => {
      const root = rootRef.current;
      if (!root) {
        return;
      }
      const range = applySearchResultHighlight({
        root,
        query: request.query,
        match,
      });
      if (!range) {
        return;
      }
      searchResultAppliedRequestRef.current = request.requestId;
      scrollConversationFindRangeIntoView(range);
      if (searchResultCleanupTimerRef.current !== undefined) {
        window.clearTimeout(searchResultCleanupTimerRef.current);
      }
      searchResultCleanupTimerRef.current = window.setTimeout(() => {
        clearSearchResultHighlight();
        onSearchResultHighlightDone?.(request.requestId);
        searchResultCleanupTimerRef.current = undefined;
      }, SEARCH_RESULT_HIGHLIGHT_DURATION_MS);
    });

    return () => window.cancelAnimationFrame(frame);
  }, [
    canLoadOlder,
    findStable,
    loadingOlder,
    mountedRowsKey,
    onSearchResultHighlightDone,
    rootRef,
    rows,
    scrollToUnit,
    pending,
    searchResultFindIndex,
    searchResultHighlightRequest,
  ]);

  useEffect(() => {
    return () => {
      clearConversationFindHighlights();
      clearSearchResultHighlight();
      if (searchResultCleanupTimerRef.current !== undefined) {
        window.clearTimeout(searchResultCleanupTimerRef.current);
      }
    };
  }, []);

  return excerpt?.key === highlightScrollKey && activeFindMatch?.rowKind === "toolCall"
    ? renderConversationFindToolExcerpt(activeFindMatch, excerpt.card)
    : null;
}
