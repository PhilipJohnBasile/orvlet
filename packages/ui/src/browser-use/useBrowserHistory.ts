// Browsing history for the address bar and Settings (specs/browser-pane-refresh-2026-10.md, row 1800).
import { useCallback, useEffect, useRef, useState } from "react";
import type { BrowserHistoryEntry } from "@orvlet/shared";
import { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { logger } from "@/logger.js";

/** Null while loading or where the platform keeps no history (web). */
export function useBrowserHistory(enabled = true): BrowserHistoryEntry[] | null {
  const history = useOptionalPlatform()?.browserHistory;
  const [entries, setEntries] = useState<BrowserHistoryEntry[] | null>(null);
  const refresh = useCallback(() => {
    if (!history) return;
    history.list().then(setEntries, (error: unknown) => logger.warn("[browser-history] listing failed", error));
  }, [history]);
  useEffect(() => {
    if (!enabled || !history) return undefined;
    refresh();
    return history.onChanged(refresh);
  }, [enabled, history, refresh]);
  return entries;
}

/**
 * Records the pages the user visits in their own tab. Agent tabs, temporary sessions and
 * unfinished loads are never recorded; the title is added when it arrives.
 */
export function useBrowserHistoryRecorder(input: {
  enabled: boolean;
  url: string;
  title: string | undefined;
  settled: boolean;
}): void {
  const history = useOptionalPlatform()?.browserHistory;
  const recordedUrl = useRef<string | null>(null);
  const recordedTitle = useRef<string | null>(null);
  const { enabled, url, title, settled } = input;
  useEffect(() => {
    if (!enabled || !history || !settled || !/^https?:/iu.test(url)) return;
    if (recordedUrl.current !== url) {
      recordedUrl.current = url;
      recordedTitle.current = title ?? null;
      void history.record({ url, ...(title ? { title } : {}) }).catch((error: unknown) => logger.warn("[browser-history] record failed", error));
      return;
    }
    if (title && recordedTitle.current !== title) {
      recordedTitle.current = title;
      void history.setTitle({ url, title }).catch((error: unknown) => logger.warn("[browser-history] title failed", error));
    }
  }, [enabled, history, settled, title, url]);
}
