// The Command ( UI The side : OrvletPromptAttachment (composer Products of sequence)→ AttachmentRef
// (v4 sendText/createSession attachments reference to the model).
//
// The Rules of Division (and CLI attachment-refs.ts the mapping counterpart):
// - localPath (desktop The mainstream: native picker / withdrawn getPathForFile / Long-laped temporary documents /
//   oversized The road is down)→ ref Directly carrying the absolute route, zero upload;
// - dataBase64 (Inbound images and other images)→ High level put (within begin/chunk/commit)→ artifact ref;
// - textContent (No route text, web Back to the back)→ Go with coding put;
// - There are no information (three)-only)→ Remove and warn (no content available, no false quotes).
import type { OrvletPromptAttachment } from "@orvlet/shared";
import type {
  AttachmentRef,
  V4AttachmentPutParams,
  V4AttachmentPutResult,
} from "@orvlet/shared/orvlet-protocol-v4";
import { logger } from "@/logger.js";
import type { AttachmentUploadOptions } from "@/v4/attachmentUploadTransaction.js";

export type AttachmentPutFn = (
  params: V4AttachmentPutParams,
  options?: AttachmentUploadOptions,
) => Promise<V4AttachmentPutResult>;

function encodeTextToBase64(text: string): string {
  const bytes = new TextEncoder().encode(text);
  let binary = "";
  const chunkSize = 0x8000;
  for (let index = 0; index < bytes.length; index += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(index, index + chunkSize));
  }
  return btoa(binary);
}

function base64ByteLength(dataBase64: string): number {
  const padding = dataBase64.endsWith("==") ? 2 : dataBase64.endsWith("=") ? 1 : 0;
  return Math.floor((dataBase64.length * 3) / 4) - padding;
}

/** The individual attachment → AttachmentRef (Required time to upload chunk transaction). return null = No content can be issued (lefted). */
export async function uploadComposerAttachment(
  put: AttachmentPutFn,
  sessionId: string,
  attachment: OrvletPromptAttachment,
  options?: AttachmentUploadOptions,
): Promise<AttachmentRef | null> {
  const fileName = attachment.filename;
  const mime = attachment.mimeType;
  // audio No variants sizeBytes fields; unified by narrow reading.
  const sizeBytes =
    "sizeBytes" in attachment && typeof attachment.sizeBytes === "number"
      ? attachment.sizeBytes
      : undefined;
  if (attachment.localPath) {
    return {
      ref: attachment.localPath,
      fileName,
      mime,
      bytes: sizeBytes ?? 0,
    };
  }
  const dataBase64 =
    "dataBase64" in attachment && attachment.dataBase64
      ? attachment.dataBase64
      : "textContent" in attachment && attachment.textContent !== undefined
        ? encodeTextToBase64(attachment.textContent)
        : null;
  if (dataBase64 === null) {
    logger.warn(
      "[v4-composer] Skipped an attachment with no local path, file data or text",
    );
    return null;
  }
  const { ref } = await put({ sessionId, fileName, mime, dataBase64 }, options);
  return {
    ref,
    fileName,
    mime,
    bytes: sizeBytes ?? base64ByteLength(dataBase64),
  };
}
