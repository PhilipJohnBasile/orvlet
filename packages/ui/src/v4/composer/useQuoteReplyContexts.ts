// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Composer draft hook for Hover Reply inset quote cards (never auto-sends).

import { useCallback, useEffect, useState } from "react";
import {
  onQuoteReplyInsert,
  type QuoteReplyAttachment,
} from "@/lib/quoteReplyContext.js";

const MAX_QUOTES = 6;

export function useQuoteReplyContexts(options: {
  workspaceKey: string;
  sessionId: string | null;
  enabled?: boolean;
  onInserted?: () => void;
}) {
  const [quoteReplies, setQuoteReplies] = useState<QuoteReplyAttachment[]>([]);

  const addQuoteReply = useCallback((quote: QuoteReplyAttachment) => {
    setQuoteReplies((current) => {
      const filtered = current.filter(
        (item) =>
          !(
            item.sourceRowId !== undefined &&
            quote.sourceRowId !== undefined &&
            item.sourceRowId === quote.sourceRowId &&
            item.excerpt === quote.excerpt
          ),
      );
      return [...filtered, quote].slice(-MAX_QUOTES);
    });
  }, []);

  const removeQuoteReply = useCallback((id: string) => {
    setQuoteReplies((current) => current.filter((item) => item.id !== id));
  }, []);

  const clearQuoteReplies = useCallback(() => {
    setQuoteReplies([]);
  }, []);

  const replaceQuoteReplies = useCallback((next: readonly QuoteReplyAttachment[]) => {
    setQuoteReplies(next.slice(-MAX_QUOTES));
  }, []);

  useEffect(() => {
    setQuoteReplies([]);
  }, [options.workspaceKey, options.sessionId]);

  useEffect(() => {
    if (options.enabled === false) return;
    return onQuoteReplyInsert((quote) => {
      if (quote.workspaceKey !== options.workspaceKey) return;
      if (quote.targetSessionId !== null && quote.targetSessionId !== options.sessionId) return;
      addQuoteReply(quote);
      options.onInserted?.();
    });
  }, [addQuoteReply, options.enabled, options.onInserted, options.sessionId, options.workspaceKey]);

  return {
    quoteReplies,
    addQuoteReply,
    removeQuoteReply,
    clearQuoteReplies,
    replaceQuoteReplies,
  };
}
