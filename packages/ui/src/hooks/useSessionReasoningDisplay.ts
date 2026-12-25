// Per-task reasoning display (specs/transcript-views.md, "Reasoning display"). One module-level
// owner backed by localStorage, so the conversation of a task and its title bar menu always agree.
import { useCallback, useSyncExternalStore } from "react";
import { toast } from "@/components/ui/toast.js";
import { useSettings } from "@/hooks/useSettingService.js";
import { useOrvletIntl } from "@/i18n/IntlProvider.js";
import { browserTranscriptViewStorage } from "@/v4/transcriptViews.js";
import {
  readStoredReasoningDisplay,
  resolveReasoningDisplaySetting,
  writeStoredReasoningDisplay,
  type ReasoningDisplay,
} from "@/v4/reasoningDisplay.js";

const listeners = new Set<() => void>();
let version = 0;
/** This window's choices (null = use default); they stand even when localStorage refuses the write. */
const chosenDisplays = new Map<string, ReasoningDisplay | null>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

function getVersion(): number {
  return version;
}

function key(workspaceKey: string, taskId: string): string {
  return `${workspaceKey}\u0000${taskId}`;
}

export function useSessionReasoningDisplay(input: {
  workspaceKey: string;
  /** Null for drafts and temporary chats: they always use the setting. */
  taskId: string | null;
}): {
  display: ReasoningDisplay;
  override: ReasoningDisplay | null;
  defaultDisplay: ReasoningDisplay;
  setOverride: (display: ReasoningDisplay | null) => void;
} {
  const { workspaceKey, taskId } = input;
  const { intl } = useOrvletIntl();
  const { settings } = useSettings();
  const defaultDisplay = resolveReasoningDisplaySetting(settings);
  useSyncExternalStore(subscribe, getVersion, getVersion);
  const chosen = taskId ? chosenDisplays.get(key(workspaceKey, taskId)) : undefined;
  const override = taskId
    ? chosen !== undefined
      ? chosen
      : (readStoredReasoningDisplay(browserTranscriptViewStorage(), workspaceKey, taskId) ?? null)
    : null;

  const setOverride = useCallback(
    (next: ReasoningDisplay | null) => {
      if (!taskId) return;
      chosenDisplays.set(key(workspaceKey, taskId), next);
      writeStoredReasoningDisplay(browserTranscriptViewStorage(), workspaceKey, taskId, next);
      version += 1;
      for (const listener of listeners) listener();
      const shown = next ?? defaultDisplay;
      toast(
        intl.formatMessage(
          { id: "reasoningDisplay.announce" },
          { display: intl.formatMessage({ id: `reasoningDisplay.option.${shown}` }) },
        ),
        { variant: "info" },
      );
    },
    [defaultDisplay, intl, taskId, workspaceKey],
  );

  return { display: override ?? defaultDisplay, override, defaultDisplay, setOverride };
}
