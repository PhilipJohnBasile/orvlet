// Per-task transcript view (specs/transcript-views.md). One module-level owner backed by
// localStorage, so the conversation of a task and the title bar menu always agree.
import { useCallback, useSyncExternalStore } from "react";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import {
  browserTranscriptViewStorage,
  normalizeTranscriptView,
  readStoredTranscriptView,
  transcriptViewEntryKey,
  writeStoredTranscriptView,
  type TranscriptView,
} from "@/v4/transcriptViews.js";

const listeners = new Set<() => void>();
let version = 0;
/** This window's choices; they stand even when localStorage refuses the write. */
const chosenViews = new Map<string, TranscriptView>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getVersion(): number {
  return version;
}

export function useSessionTranscriptView(input: {
  workspaceKey: string;
  /** Null for drafts and temporary chats: they always use the default view. */
  taskId: string | null;
}): { view: TranscriptView; setView: (view: TranscriptView) => void } {
  const { workspaceKey, taskId } = input;
  const { intl } = useOrvletIntl();
  const { settings } = useSettings();
  const defaultView = normalizeTranscriptView(settings?.transcriptViewDefault);
  // Re-read whenever any view changed a task's view.
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const view = taskId
    ? (chosenViews.get(transcriptViewEntryKey(workspaceKey, taskId)) ??
      readStoredTranscriptView(browserTranscriptViewStorage(), workspaceKey, taskId) ??
      defaultView)
    : defaultView;

  const setView = useCallback(
    (next: TranscriptView) => {
      if (!taskId) return;
      chosenViews.set(transcriptViewEntryKey(workspaceKey, taskId), next);
      writeStoredTranscriptView(browserTranscriptViewStorage(), workspaceKey, taskId, next, defaultView);
      version += 1;
      for (const listener of listeners) listener();
      // The toast is the visible confirmation; the live announcer reads it (polite).
      toast(
        intl.formatMessage(
          { id: "transcriptViews.announce" },
          { view: intl.formatMessage({ id: `transcriptViews.view.${next}` }) },
        ),
        { variant: "info" },
      );
    },
    [defaultView, intl, taskId, workspaceKey],
  );

  return { view, setView };
}
