// Message-stream display settings projection for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only reshapes shared settings
// and the reasoning display; no pane state is written.
import type { AppSettings } from "@orvlet/shared";
import type { ReasoningDisplay } from "@/v4/reasoningDisplay.js";
import { resolveAppFollowupMode } from "@/v4/composer/followupModeSettings.js";

export interface MessageStreamDisplaySettingsInput {
  sharedSettings: AppSettings | null | undefined;
  transcriptVerbose: boolean;
  reasoningDisplay: ReasoningDisplay;
}

export function resolveMessageStreamDisplaySettings({
  sharedSettings,
  transcriptVerbose,
  reasoningDisplay,
}: MessageStreamDisplaySettingsInput) {
  const appFollowupMode = resolveAppFollowupMode(sharedSettings);
  const messageStreamShowReasoning = reasoningDisplay !== "hidden";
  const messageStreamShowTodos = sharedSettings?.messageStreamShowTodos ?? false;
  const toolGroupingExploreEnabled =
    !transcriptVerbose && (sharedSettings?.toolGroupingExploreEnabled ?? true);
  const toolGroupingTerminalEnabled =
    !transcriptVerbose && (sharedSettings?.toolGroupingTerminalEnabled ?? true);
  const toolGroupingChangesEnabled =
    !transcriptVerbose && (sharedSettings?.toolGroupingChangesEnabled ?? false);
  return {
    appFollowupMode,
    messageStreamShowReasoning,
    messageStreamShowTodos,
    toolGroupingExploreEnabled,
    toolGroupingTerminalEnabled,
    toolGroupingChangesEnabled,
  };
}
