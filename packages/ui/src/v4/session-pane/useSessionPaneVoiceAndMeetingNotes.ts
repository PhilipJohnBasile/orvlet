// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Voice conversation mode and meeting-notes recording/transcription lifecycle
// for SessionPane (row 3494).

import { useEffect, useRef, type MutableRefObject, type RefObject } from "react";
import type { ConversationSnapshot } from "@orvlet/shared/orvlet-protocol-v4";
import { toast } from "@/components/ui/toast.js";
import type { useOptionalPlatform } from "@/hooks/usePlatform.js";
import { useOptionalSettingsSnapshot } from "@/hooks/useSettingService.js";
import { MEETING_NOTES_EVENT, runMeetingNotes, runMeetingNotesOnce } from "@/lib/meetingNotes.js";
import {
  meetingNotesArtifactState,
  type MeetingNotesArtifactExpectation,
} from "@/lib/meetingNotesArtifactReady.js";
import type {
  ConversationComposerSendOptions,
  ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import { uploadComposerAttachment } from "@/v4/composer/attachmentUpload.js";
import type { useV4Conversation } from "@/v4/V4ConversationContext.js";
import { useVoiceAvatarPreference } from "@/v4/voice/VoiceAvatar.js";
import { useVoiceAvatarCharacter } from "@/v4/voice/useVoiceAvatarCharacter.js";
import { useVoiceConversation } from "@/v4/voice/useVoiceConversation.js";
import { useVoiceTaskCommands } from "@/v4/voice/useVoiceTaskCommands.js";
import { useSessionPaneMeetingNotesArtifactWaiters } from "../useSessionPaneMeetingNotesArtifactWaiters.js";
import { useSessionPaneResolveInteractionByVoice } from "../useSessionPaneResolveInteractionByVoice.js";
import { useSessionPaneSendVoiceUtterance } from "../useSessionPaneSendVoiceUtterance.js";
import { useSessionPaneStopTurnForBargeIn } from "../useSessionPaneStopTurnForBargeIn.js";
import type { SessionPaneDispatchCommand } from "./types.js";

type PlatformShape = ReturnType<typeof useOptionalPlatform>;
type V4ConversationShape = ReturnType<typeof useV4Conversation>;

export interface SessionPaneVoiceAndMeetingNotesInput {
  sessionId: string | null;
  workspacePath: string;
  workspaceIdentity: string | undefined;
  remoteSessionId: string | null | undefined;
  readOnly: boolean;
  focused: boolean;
  snapshot: ConversationSnapshot | null;
  snapshotRef: RefObject<ConversationSnapshot | null>;
  platform: PlatformShape;
  attachmentPut: V4ConversationShape["attachmentPut"];
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  handleSendText: (
    text: string,
    options?: ConversationComposerSendOptions,
  ) => Promise<ConversationComposerSendResult>;
  handleStop: (source: "button" | "escape") => void;
  dispatchCommand: SessionPaneDispatchCommand;
  voiceToggleRef: MutableRefObject<() => void>;
}

export function useSessionPaneVoiceAndMeetingNotes({
  sessionId,
  workspacePath,
  workspaceIdentity,
  remoteSessionId,
  readOnly,
  focused,
  snapshot,
  snapshotRef,
  platform,
  attachmentPut,
  createSubmissionFromComposer,
  handleSendText,
  handleStop,
  dispatchCommand,
  voiceToggleRef,
}: SessionPaneVoiceAndMeetingNotesInput) {
  const meetingNotesArtifactWaiterRef = useRef<{
    taskId: string;
    expectation: MeetingNotesArtifactExpectation;
    resolve: (ready: boolean) => void;
    cleanup: () => void;
  } | null>(null);

  const { finishMeetingNotesArtifactWaiter, waitForMeetingNotesArtifact } =
    useSessionPaneMeetingNotesArtifactWaiters({
      meetingNotesArtifactWaiterRef,
      sessionId,
      remoteSessionId,
      workspacePath,
      snapshotRef,
    });

  // Main's recording id expires after ten minutes. A notes turn is trash-eligible only when its
  // completed-success header and successful Write row both appear in this task's validated snapshot.
  useEffect(() => {
    const waiter = meetingNotesArtifactWaiterRef.current;
    if (!waiter) return;
    if (waiter.taskId !== sessionId || remoteSessionId) {
      finishMeetingNotesArtifactWaiter(false);
      return;
    }
    const rows = snapshot?.sessionId === waiter.taskId ? snapshot.rows.window : [];
    const artifactState = meetingNotesArtifactState(rows, waiter.expectation);
    if (artifactState === "ready") finishMeetingNotesArtifactWaiter(true);
    else if (artifactState === "not-ready") finishMeetingNotesArtifactWaiter(false);
  }, [finishMeetingNotesArtifactWaiter, remoteSessionId, sessionId, snapshot]);

  useEffect(
    () => () => finishMeetingNotesArtifactWaiter(false),
    [finishMeetingNotesArtifactWaiter],
  );

  // Meeting notes (specs/meeting-notes.md): `/meeting-notes` for this task runs here.
  useEffect(() => {
    if (!sessionId || readOnly) return;
    const handler = (event: Event) => {
      const detail = (event as CustomEvent<{ taskId?: string }>).detail;
      if (detail?.taskId !== sessionId || event.defaultPrevented) return;
      event.preventDefault();
      if (
        remoteSessionId ||
        !platform?.transcribeMeetingRecording ||
        !platform.discardMeetingRecording
      ) {
        toast("Meeting notes are made on this Mac; open a local task.");
        return;
      }
      const taskId = sessionId;
      const transcribe = () => platform.transcribeMeetingRecording!(taskId);
      const discard = platform.discardMeetingRecording.bind(platform);
      void runMeetingNotesOnce(sessionId, () =>
        runMeetingNotes({
          transcribe,
          discard,
          upload: (file) =>
            uploadComposerAttachment(attachmentPut, sessionId, {
              kind: "file",
              filename: file.fileName,
              mimeType: "text/plain",
              sizeBytes: new TextEncoder().encode(file.text).length,
              textContent: file.text,
            }),
          send: async (text, attachments) => {
            const largestRowId =
              snapshotRef.current?.sessionId === taskId
                ? snapshotRef.current.rows.window.reduce(
                    (largest, row) => Math.max(largest, row.rowId),
                    -1,
                  )
                : -1;
            const afterRowId = largestRowId < 0 ? null : largestRowId;
            const submission = createSubmissionFromComposer();
            if (!submission) return { accepted: false, afterRowId };
            return {
              accepted: (await handleSendText(text, { submission, attachments })) === "sent",
              afterRowId,
            };
          },
          waitForArtifact: (waiterInput) => waitForMeetingNotesArtifact(taskId, waiterInput),
        }),
      ).then((outcome) => {
        if (outcome.kind === "failed") toast(outcome.message, { variant: "warning" });
        else if (outcome.kind === "sent" && outcome.warning)
          toast(outcome.warning, { variant: "warning" });
        else if (outcome.kind === "sent" && outcome.trashed)
          toast("The recording was moved to the Trash.");
      });
    };
    window.addEventListener(MEETING_NOTES_EVENT, handler);
    return () => window.removeEventListener(MEETING_NOTES_EVENT, handler);
  }, [
    attachmentPut,
    createSubmissionFromComposer,
    handleSendText,
    platform,
    readOnly,
    remoteSessionId,
    sessionId,
    snapshotRef,
    waitForMeetingNotesArtifact,
  ]);

  // Voice conversation mode (specs/voice-conversation.md, specs/voice-screen-context.md).
  const voiceScreenContextEnabled =
    useOptionalSettingsSnapshot()?.voiceScreenContextEnabled === true;
  const { sendVoiceUtterance } = useSessionPaneSendVoiceUtterance({
    attachmentPut,
    createSubmissionFromComposer,
    handleSendText,
    platform,
    sessionId,
    voiceScreenContextEnabled,
  });
  const { resolveInteractionByVoice } = useSessionPaneResolveInteractionByVoice({
    dispatchCommand,
    sessionId,
  });
  const { stopTurnForBargeIn } = useSessionPaneStopTurnForBargeIn({ handleStop });
  const voiceAvatar = useVoiceAvatarPreference();
  const voiceTaskCommands = useVoiceTaskCommands({
    taskId: sessionId ?? null,
    workspacePath,
    ...(workspaceIdentity ? { workspaceIdentity } : {}),
  });
  const voiceConversation = useVoiceConversation({
    sessionId: readOnly ? null : sessionId,
    focused,
    snapshot,
    send: sendVoiceUtterance,
    resolveInteraction: resolveInteractionByVoice,
    stopTurn: stopTurnForBargeIn,
    runTaskCommand: voiceTaskCommands.run,
  });
  voiceToggleRef.current = voiceConversation.toggle;
  const voiceAvatarCharacter = useVoiceAvatarCharacter(
    platform,
    voiceAvatar.enabled && voiceConversation.state.phase !== "off",
  );

  return {
    voiceAvatar,
    voiceTaskCommands,
    voiceConversation,
    voiceAvatarCharacter,
  };
}
