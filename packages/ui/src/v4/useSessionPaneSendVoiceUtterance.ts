// Voice-utterance sender for SessionPane (extracted from
// SessionPane.tsx, row 3494). The callback only attaches screen and
// camera context and forwards the utterance through the composer send
// path; no pane state is written.
import { useCallback } from "react";
import type { IPlatformService } from "@orvlet/shared";
import type {
  ConversationComposerSendOptions,
  ConversationComposerSendResult,
} from "@/v4/ConversationComposer.js";
import type { ComposerSubmissionConfig } from "@/v4/composer/composerSubmissionConfig.js";
import type { AttachmentPutFn } from "@/v4/composer/attachmentUpload.js";
import { uploadComposerAttachment } from "@/v4/composer/attachmentUpload.js";
import { prepareVoiceScreenAttachment } from "@/lib/voiceScreenContext.js";
import { prepareVoiceCameraAttachments } from "@/lib/voiceCameraAttachmentsV153Row1216.js";
import type { VoiceCameraFrame } from "@/lib/voiceCameraFrameBufferV153Row1216.js";
import { toast } from "@/components/ui/toast.js";

export interface SessionPaneSendVoiceUtteranceInput {
  attachmentPut: AttachmentPutFn;
  createSubmissionFromComposer: () => ComposerSubmissionConfig | null;
  handleSendText: (
    text: string,
    options?: ConversationComposerSendOptions,
  ) => Promise<ConversationComposerSendResult>;
  platform: IPlatformService | null;
  sessionId: string | null;
  voiceScreenContextEnabled: boolean;
}

export function useSessionPaneSendVoiceUtterance({
  attachmentPut,
  createSubmissionFromComposer,
  handleSendText,
  platform,
  sessionId,
  voiceScreenContextEnabled,
}: SessionPaneSendVoiceUtteranceInput) {
  const sendVoiceUtterance = useCallback(
    async (
      text: string,
      voiceSessionId: string,
      cameraFrames: readonly VoiceCameraFrame[],
    ): Promise<boolean> => {
      const submission = createSubmissionFromComposer();
      if (!submission) return false;
      const screen = await prepareVoiceScreenAttachment({
        enabled: voiceScreenContextEnabled && Boolean(sessionId),
        text,
        voiceSessionId,
        capture: platform?.captureVoiceScreenContext?.bind(platform),
        upload: async (image) =>
          sessionId
            ? uploadComposerAttachment(attachmentPut, sessionId, {
                kind: "image",
                filename: image.fileName,
                mimeType: image.mimeType,
                dataBase64: image.dataBase64,
                sizeBytes: image.sizeBytes,
              })
            : null,
      });
      if (screen.kind === "failed")
        toast(screen.message, { variant: "warning", dedupeKey: "voice-screen" });
      // Camera context (specs/voice-camera-context-v153-row-1216.md): the latest in-memory frames of
      // this voice session become ordinary image attachments of this one utterance. A failed upload
      // sends the words without images.
      const camera = await prepareVoiceCameraAttachments({
        frames: sessionId ? cameraFrames : [],
        upload: async (image) =>
          sessionId
            ? uploadComposerAttachment(attachmentPut, sessionId, {
                kind: "image",
                filename: image.fileName,
                mimeType: image.mimeType,
                dataBase64: image.dataBase64,
                sizeBytes: image.sizeBytes,
              })
            : null,
      });
      if (camera.kind === "failed")
        toast(camera.message, { variant: "warning", dedupeKey: "voice-camera" });
      const combined = [
        ...(screen.kind === "attached" ? [screen.attachment] : []),
        ...(camera.kind === "attached" ? camera.attachments : []),
      ];
      const attachments = combined.length > 0 ? combined : undefined;
      return (
        (await handleSendText(text, { submission, ...(attachments ? { attachments } : {}) })) ===
        "sent"
      );
    },
    [
      attachmentPut,
      createSubmissionFromComposer,
      handleSendText,
      platform,
      sessionId,
      voiceScreenContextEnabled,
    ],
  );
  return { sendVoiceUtterance };
}
