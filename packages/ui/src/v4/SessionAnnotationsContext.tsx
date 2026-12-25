// Per-task conversation annotations shared by the chapter rail, the Pin as chapter action, the
// suggested-task chips and the transcript view menu (specs/session-chapters.md,
// specs/suggested-tasks.md, specs/transcript-views.md). SessionPane owns the value; components read
// it and send commands through it.
import { createContext, useContext, type ReactNode } from "react";
import type { TaskAnnotations } from "@/hooks/useTaskAnnotations.js";
import type { TranscriptView } from "@/v4/transcriptViews.js";

export interface SessionAnnotationsContextValue {
  taskId: string;
  workspacePath: string;
  workspaceIdentity?: string;
  remoteSessionId?: string;
  annotations: TaskAnnotations;
  /** Turn of each SuggestTask call, from the unfiltered rows. */
  suggestionTurnByToolCallId: ReadonlyMap<string, string>;
  transcriptView: TranscriptView;
  setTranscriptView(view: TranscriptView): void;
  /** The pane chrome (workspace badge, agent chip, close) floats at the top-left corner. */
  paneChromeAtTopLeft: boolean;
}

const SessionAnnotationsContext = createContext<SessionAnnotationsContextValue | null>(null);

export function SessionAnnotationsProvider({
  value,
  children,
}: {
  value: SessionAnnotationsContextValue | null;
  children: ReactNode;
}) {
  return (
    <SessionAnnotationsContext.Provider value={value}>{children}</SessionAnnotationsContext.Provider>
  );
}

/** Null outside a saved task's conversation (drafts, replays, side panes). */
export function useSessionAnnotations(): SessionAnnotationsContextValue | null {
  return useContext(SessionAnnotationsContext);
}
