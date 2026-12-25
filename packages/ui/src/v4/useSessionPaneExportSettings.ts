// Export-settings projection for SessionPane (extracted from
// SessionPane.tsx, row 3494). The memo only derives the export
// header from the snapshot config; no pane state is written.
import { useMemo } from "react";

export interface SessionPaneExportSettingsInput {
  snapshot: {
    config?: {
      provider: string;
      model: string;
      thought: string;
      mode: string;
      agentProfile?: { name: string };
    };
  } | null | undefined;
}

export function useSessionPaneExportSettings({
  snapshot,
}: SessionPaneExportSettingsInput) {
  const exportSettings = useMemo(
    () =>
      snapshot?.config
        ? {
            provider: snapshot.config.provider,
            model: snapshot.config.model,
            thoughtLevel: snapshot.config.thought,
            mode: snapshot.config.mode,
            ...(snapshot.config.agentProfile
              ? { agentProfile: snapshot.config.agentProfile.name }
              : {}),
          }
        : undefined,
    [snapshot?.config],
  );
  return { exportSettings };
}
