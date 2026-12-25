// Timeline scroll-memory key for SessionPane (extracted
// from SessionPane.tsx, row 3494). Pure: only builds the
// scroll-memory key; no pane state is written.
import { buildChatSessionScrollMemoryKey } from "@/lib/chatSessionScrollMemory.js";

export interface TimelineScrollMemoryKeyInput {
  workspacePath: string;
  workspaceIdentity: string | undefined;
  paneId: string;
  sessionId: string | null;
}

export function resolveTimelineScrollMemoryKey({ workspacePath, workspaceIdentity, paneId, sessionId }: TimelineScrollMemoryKeyInput) {
  const timelineScrollMemoryKey = buildChatSessionScrollMemoryKey({
    workspacePath,
    workspaceIdentity,
    paneId,
    sessionId,
    taskId: null,
  });
  return { timelineScrollMemoryKey };
}
