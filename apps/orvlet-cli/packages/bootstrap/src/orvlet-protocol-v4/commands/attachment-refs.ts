// Appendix of the command: AttachmentRef (Reference to the model)→ core TurnAttachment The agreement’s borders.
//
// ref The two forms (with the projection side) buildUserInputRow The Local Route / artifact URI"Note to Couples:
// 1. URI ref (orvlet-artifact:// waiting for the belt scheme:/) — by attachment chunk transaction the content of the deposit is referred to:
//    - The picture: content Directly carrying URI, core of attachment-artifacts Analysis chain when model request
//      read back data URL (and externalizePromptAttachments The product is identical, not linked to the code,
//      Avoid big graphs to enlarge memory in the command layer).
//    - PDF: retain URI given to core of PDF resolver; Other Non-Images: Read Back artifact and the old
//      decodeTextProtocolAttachment Language is resolved ≤64KiB The text
//      The content (excess limit)/not opened → Keep only displayed and not falsified content).
// 2. Local routes ref (desktop the absolute route) — according to old mapProtocolPromptAttachment of
//    localPath The branch is shot path and citation, core There is already reading the value and downward strategy.
import type { TurnAttachment } from "@orvlet/core";
import type { AttachmentRef } from "@orvlet/shared/orvlet-protocol-v4";
import type { OrvletApp } from "../../app/types.js";

const URI_REF_PATTERN = /^[a-zA-Z][a-zA-Z\d+.-]*:\/\//;
const INLINE_TEXT_ATTACHMENT_MAX_BYTES = 64 * 1024;

function isUriAttachmentRef(ref: string): boolean {
  return URI_REF_PATTERN.test(ref);
}

function displayMetaOf(
  ref: AttachmentRef,
): Pick<TurnAttachment, "filename" | "mimeType" | "sizeBytes"> {
  return {
    filename: ref.fileName,
    mimeType: ref.mime,
    sizeBytes: ref.bytes,
  };
}

function isImageRef(ref: AttachmentRef): boolean {
  return ref.mime.split(";", 1)[0]?.trim().toLowerCase().startsWith("image/") ?? false;
}

function isVideoRef(ref: AttachmentRef): boolean {
  return ref.mime.split(";", 1)[0]?.trim().toLowerCase().startsWith("video/") ?? false;
}

function isAudioRef(ref: AttachmentRef): boolean {
  return ref.mime.split(";", 1)[0]?.trim().toLowerCase().startsWith("audio/") ?? false;
}

function isPdfRef(ref: AttachmentRef): boolean {
  return ref.mime.split(";", 1)[0]?.trim().toLowerCase() === "application/pdf";
}

/** data URL (data:<mime>;base64,<payload>)→ utf8 The text; not base64 data URL Return to the original text. */
function decodeDataUrlText(content: string): string | undefined {
  if (!content.startsWith("data:")) return content;
  const commaIndex = content.indexOf(",");
  if (commaIndex === -1) return undefined;
  const header = content.slice(0, commaIndex);
  const payload = content.slice(commaIndex + 1);
  if (!header.includes(";base64")) return decodeURIComponent(payload);
  try {
    return Buffer.from(payload, "base64").toString("utf8");
  } catch {
    return undefined;
  }
}

async function mapAttachmentRef(app: OrvletApp, ref: AttachmentRef): Promise<TurnAttachment> {
  const displayMeta = displayMetaOf(ref);
  if (!isUriAttachmentRef(ref.ref)) {
    // Local route reference: delivered core The Documents/The image read the link (specific values and decrease are built).
    if (isVideoRef(ref)) {
      return { path: ref.ref, type: "video", ...displayMeta };
    }
    if (isAudioRef(ref)) {
      return { path: ref.ref, type: "audio", ...displayMeta };
    }
    return {
      path: ref.ref,
      type: isImageRef(ref) ? "image" : isPdfRef(ref) ? "pdf" : "file",
      ...displayMeta,
    };
  }
  if (isImageRef(ref)) {
    // The image URI ref: content carrying an artifact URI, requested by the model via resolveAttachmentDataUrl
    // Read back (similar to the externalizePromptAttachments output, naturally exempt from a second export).
    return { content: ref.ref, path: ref.fileName, type: "image", ...displayMeta };
  }
  if (isVideoRef(ref)) {
    // video URI ref: combined with the picture — content carrying artifact URI, request for the model data URL.
    return { content: ref.ref, path: ref.fileName, type: "video", ...displayMeta };
  }
  if (isAudioRef(ref)) {
    // Audio URI ref: the runtime reads the artifact back as a data URL (specs/orvlet-engine-audio-input.md).
    return { content: ref.ref, path: ref.fileName, type: "audio", ...displayMeta };
  }
  if (isPdfRef(ref)) {
    // PDF URI ref must be retained durable URI, given to core to read data URL; cannot be UTF-8 The text decoded.
    return { content: ref.ref, path: ref.fileName, type: "pdf", ...displayMeta };
  }
  // Not a picture URI ref: according to old decodeTextProtocolAttachment The word is returned ≤64KiB The text content.
  if (ref.bytes > INLINE_TEXT_ATTACHMENT_MAX_BYTES) {
    return { type: "file", ...displayMeta };
  }
  try {
    const artifact = await app.readToolResultArtifact(ref.ref);
    const text = decodeDataUrlText(artifact.content);
    return text !== undefined
      ? { content: text, path: ref.fileName, type: "file", ...displayMeta }
      : { type: "file", ...displayMeta };
  } catch {
    // The failure ( TTL Recycled/Write Failure: Keep the display of the data and do not allow the entire submission to fail.
    return { type: "file", ...displayMeta };
  }
}

/**
 * sendText/createSession/editUserQuery Shared by: attachments Reference to groups → core TurnAttachment[].
 * The empty group/Lack of province → undefined (sendInput No attachments with no fields).
 */
export async function mapAttachmentRefsToTurnAttachments(
  app: OrvletApp,
  refs: readonly AttachmentRef[] | undefined,
): Promise<TurnAttachment[] | undefined> {
  if (!refs || refs.length === 0) return undefined;
  const mapped = await Promise.all(refs.map((ref) => mapAttachmentRef(app, ref)));
  return mapped.length > 0 ? mapped : undefined;
}
