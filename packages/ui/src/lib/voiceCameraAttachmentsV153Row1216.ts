import type { AttachmentRef } from "@orvlet/shared/orvlet-protocol-v4";
import {
  VOICE_CAMERA_FRAME_BUFFER_CAPACITY,
  type VoiceCameraFrame,
} from "./voiceCameraFrameBufferV153Row1216.js";

export type VoiceCameraAttachmentResult =
  | { kind: "none" }
  | { kind: "attached"; attachments: AttachmentRef[] }
  | { kind: "failed"; message: string };

/** Uploads only recent in-memory camera frames; callers attach them to the current voice utterance. */
export async function prepareVoiceCameraAttachments(input: {
  frames: readonly VoiceCameraFrame[];
  upload(image: {
    fileName: string;
    mimeType: "image/jpeg";
    dataBase64: string;
    sizeBytes: number;
  }): Promise<AttachmentRef | null>;
}): Promise<VoiceCameraAttachmentResult> {
  const frames = input.frames.slice(-VOICE_CAMERA_FRAME_BUFFER_CAPACITY);
  if (frames.length === 0) return { kind: "none" };
  const attachments: AttachmentRef[] = [];
  try {
    for (const [index, frame] of frames.entries()) {
      const padding = frame.dataBase64.endsWith("==") ? 2 : frame.dataBase64.endsWith("=") ? 1 : 0;
      const attachment = await input.upload({
        fileName: `Voice camera ${index + 1}.jpg`,
        mimeType: "image/jpeg",
        dataBase64: frame.dataBase64,
        sizeBytes: Math.floor((frame.dataBase64.length * 3) / 4) - padding,
      });
      if (!attachment)
        return {
          kind: "failed",
          message: "Camera context was not attached: an image could not be uploaded.",
        };
      attachments.push(attachment);
    }
    return { kind: "attached", attachments };
  } catch (error) {
    return {
      kind: "failed",
      message: `Camera context was not attached: ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}
