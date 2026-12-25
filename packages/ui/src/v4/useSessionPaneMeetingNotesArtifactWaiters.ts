// Meeting-notes artifact waiters for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callbacks only resolve the pending
// artifact waiter against the current snapshot; no pane state is
// written.
import { useCallback } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import type { MeetingNotesArtifactWaitInput } from "@/lib/meetingNotes.js";
import {
  meetingNotesArtifactState,
  type MeetingNotesArtifactExpectation,
} from "@/lib/meetingNotesArtifactReady.js";

export interface SessionPaneMeetingNotesArtifactWaitersInput {
  meetingNotesArtifactWaiterRef: {
    current: {
      taskId: string;
      expectation: MeetingNotesArtifactExpectation;
      resolve: (ready: boolean) => void;
      cleanup: () => void;
    } | null;
  };
  sessionId: string | null;
  remoteSessionId: string | null | undefined;
  workspacePath: string;
  snapshotRef: { current: ConversationSnapshot | null };
}

export function useSessionPaneMeetingNotesArtifactWaiters({
  meetingNotesArtifactWaiterRef,
  sessionId,
  remoteSessionId,
  workspacePath,
  snapshotRef,
}: SessionPaneMeetingNotesArtifactWaitersInput) {
  // Meeting-note Trash waits for the same task's completed turn and successful notes Write evidence.
  const finishMeetingNotesArtifactWaiter = useCallback((ready: boolean) => {
    const waiter = meetingNotesArtifactWaiterRef.current;
    if (!waiter) return;
    meetingNotesArtifactWaiterRef.current = null;
    waiter.cleanup();
    waiter.resolve(ready);
  }, []);
  const waitForMeetingNotesArtifact = useCallback(
    (taskId: string, input: MeetingNotesArtifactWaitInput): Promise<boolean> => {
      if (taskId !== sessionId || remoteSessionId || input.signal.aborted)
        return Promise.resolve(false);
      const expectation: MeetingNotesArtifactExpectation = {
        afterRowId: input.afterRowId,
        message: input.message,
        relativePath: input.relativePath,
        workspacePath,
      };
      const current =
        snapshotRef.current?.sessionId === taskId ? snapshotRef.current.rows.window : [];
      const currentState = meetingNotesArtifactState(current, expectation);
      if (currentState === "ready") return Promise.resolve(true);
      if (currentState === "not-ready") return Promise.resolve(false);
      if (meetingNotesArtifactWaiterRef.current) finishMeetingNotesArtifactWaiter(false);
      return new Promise<boolean>((resolve) => {
        const onAbort = () => {
          if (meetingNotesArtifactWaiterRef.current?.resolve === resolve)
            finishMeetingNotesArtifactWaiter(false);
        };
        input.signal.addEventListener("abort", onAbort, { once: true });
        meetingNotesArtifactWaiterRef.current = {
          taskId,
          expectation,
          resolve,
          cleanup: () => input.signal.removeEventListener("abort", onAbort),
        };
      });
    },
    [finishMeetingNotesArtifactWaiter, remoteSessionId, sessionId, workspacePath],
  );
  return { finishMeetingNotesArtifactWaiter, waitForMeetingNotesArtifact };
}
