// Session-annotations context value for SessionPane (extracted
// from SessionPane.tsx, row 3494). The memo only assembles the
// annotations context value; no pane state is written.
import { useMemo } from "react";
import type { TaskAnnotations } from "@/hooks/useTaskAnnotations.js";
import type { TranscriptView } from "@/v4/transcriptViews.js";
import type { SessionAnnotationsContextValue } from "@/v4/SessionAnnotationsContext.js";

export interface SessionPaneSessionAnnotationsValueInput {
  annotationScope: {
    taskId: string;
    workspacePath: string;
    workspaceIdentity?: string;
  } | null;
  remoteSessionId: string | null | undefined;
  taskAnnotations: TaskAnnotations;
  suggestionTurnByToolCallId: ReadonlyMap<string, string>;
  transcriptView: TranscriptView;
  setTranscriptView: (view: TranscriptView) => void;
  paneChromeAtTopLeft: boolean;
}

export function useSessionPaneSessionAnnotationsValue({
  annotationScope,
  remoteSessionId,
  taskAnnotations,
  suggestionTurnByToolCallId,
  transcriptView,
  setTranscriptView,
  paneChromeAtTopLeft,
}: SessionPaneSessionAnnotationsValueInput) {
  const sessionAnnotationsValue = useMemo<SessionAnnotationsContextValue | null>(
    () =>
      annotationScope
        ? {
            ...annotationScope,
            ...(remoteSessionId ? { remoteSessionId } : {}),
            annotations: taskAnnotations,
            suggestionTurnByToolCallId,
            transcriptView,
            setTranscriptView,
            paneChromeAtTopLeft,
          }
        : null,
    [
      annotationScope,
      remoteSessionId,
      paneChromeAtTopLeft,
      setTranscriptView,
      suggestionTurnByToolCallId,
      taskAnnotations,
      transcriptView,
    ],
  );
  return { sessionAnnotationsValue };
}
