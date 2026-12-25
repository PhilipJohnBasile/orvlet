// Meaning search and local summaries for the Background tasks pane (row 2776). The Host reads the
// child session transcripts and runs the on-device encoder; this hook keeps only the last result.
import { useCallback, useState } from "react";
import type {
  IBackgroundSessionSearchService,
  BackgroundSessionSearchResult,
} from "@orvlet/services";
import { useOptionalBaseWorkspaceServices } from "@/hooks/useWorkspaceServices.js";
import { logger } from "@/logger.js";

export interface BackgroundSessionSummaryState {
  text?: string;
  messages?: number;
  busy: boolean;
  error?: string;
}

export function useBackgroundSessionSearch() {
  const service: IBackgroundSessionSearchService | null =
    useOptionalBaseWorkspaceServices()?.backgroundSessionSearchService ?? null;
  const [searching, setSearching] = useState(false);
  const [result, setResult] = useState<BackgroundSessionSearchResult | null>(null);
  const [summaries, setSummaries] = useState<Record<string, BackgroundSessionSummaryState>>({});

  const search = useCallback(
    async (request: Parameters<IBackgroundSessionSearchService["search"]>[0]) => {
      if (!service) {
        setResult({ available: false, reason: "notConfigured", errorMessage: "Meaning search is not available in this window.", matches: [] });
        return null;
      }
      setSearching(true);
      try {
        const next = await service.search(request);
        setResult(next);
        return next;
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[background-sessions] meaning search failed", { error: message });
        setResult({ available: false, reason: "failed", errorMessage: message, matches: [] });
        return null;
      } finally {
        setSearching(false);
      }
    },
    [service],
  );

  const summarize = useCallback(
    async (request: Parameters<IBackgroundSessionSearchService["summarize"]>[0]) => {
      setSummaries((current) => ({ ...current, [request.sessionId]: { ...current[request.sessionId], busy: true, error: undefined } }));
      if (!service) {
        setSummaries((current) => ({ ...current, [request.sessionId]: { busy: false, error: "Local summaries are not available in this window." } }));
        return;
      }
      try {
        const next = await service.summarize(request);
        setSummaries((current) => ({ ...current, [request.sessionId]: { text: next.summary, messages: next.messages, busy: false } }));
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        logger.warn("[background-sessions] local summary failed", { error: message });
        setSummaries((current) => ({ ...current, [request.sessionId]: { busy: false, error: message } }));
      }
    },
    [service],
  );

  const clearSearch = useCallback(() => setResult(null), []);

  return { available: Boolean(service), searching, result, summaries, search, summarize, clearSearch };
}
