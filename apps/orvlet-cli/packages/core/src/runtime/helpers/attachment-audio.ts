// Audio attachments (specs/orvlet-engine-audio-input.md, "Desktop chat attachments"): a WAV or MP3
// file the user attached becomes an `audio/wav` or `audio/mpeg` file block, which an OpenAI-compatible
// provider sends as `input_audio`. Other audio formats and oversized files keep the local-path note.
import { basename, isFileSystemPortError, resolvePath } from "../deps.js";
import type { FilePartSource, FileSystemPort, TurnAttachment } from "../deps.js";
import type { ResolvedTurnAttachment } from "../types.js";
import { persistAttachmentDataUrl } from "./attachment-artifacts.js";
import { base64PayloadByteLength, isStrictBase64Payload } from "./attachment-data-url.js";
import { resolvedPlaceholderAttachment } from "./attachment-placeholder.js";
import { resolvedPathReferenceAttachment } from "./attachment-path-reference.js";
import { isTranscodableAudioPath, transcodeAudioBytesToWav, transcodeAudioFileToWav } from "./audio-transcode.js";
import type { InlineMediaResolverOptions } from "./inline-media-resolver.js";

import { AUDIO_INPUT_MAX_BYTES, inferAudioMimeFromPath, type AudioInputMimeType } from "./audio-formats.js";
export { AUDIO_INPUT_MAX_BYTES, inferAudioMimeFromPath, type AudioInputMimeType };

/** Normalizes the WAV and MP3 MIME spellings browsers and macOS use. */
export function normalizeAudioMime(mime: string | undefined): AudioInputMimeType | undefined {
  const type = mime?.split(";", 1)[0]?.trim().toLowerCase();
  if (type === "audio/wav" || type === "audio/x-wav" || type === "audio/wave" || type === "audio/vnd.wave") {
    return "audio/wav";
  }
  if (type === "audio/mpeg" || type === "audio/mp3" || type === "audio/x-mp3" || type === "audio/mpeg3") {
    return "audio/mpeg";
  }
  return undefined;
}

/** Whether a protocol attachment (by MIME or path) is audio the runtime should treat as audio. */
export function isAudioAttachment(mime: string | undefined, path: string | undefined): boolean {
  return (mime?.toLowerCase().startsWith("audio/") ?? false) || (path !== undefined && inferAudioMimeFromPath(path) !== undefined);
}

interface LocalAudioOptions extends Omit<InlineMediaResolverOptions, "existingArtifactUri"> {
  fileSystemPort: FileSystemPort;
  workingDirectory: string;
}

export async function resolveLocalAudioAttachment(
  attachment: TurnAttachment,
  index: number,
  options: LocalAudioOptions,
): Promise<ResolvedTurnAttachment> {
  const attachmentPath = attachment.path!;
  const absolutePath = resolvePath(options.workingDirectory, attachmentPath);
  const filename = basename(absolutePath);
  const mime = normalizeAudioMime(attachment.mimeType) ?? inferAudioMimeFromPath(absolutePath);
  const source: FilePartSource = {
    type: "file",
    path: absolutePath,
    text: { value: attachmentPath, start: 0, end: attachmentPath.length },
  };
  if (!mime) {
    // M4A and FLAC are converted to WAV on this Mac (row 1759); anything else keeps the path note.
    const converted = isTranscodableAudioPath(absolutePath) ? await transcodeAudioFileToWav(absolutePath, options.abortSignal) : undefined;
    if (converted && converted.length > 0 && converted.length <= AUDIO_INPUT_MAX_BYTES) {
      return audioBlock(attachment, index, options, {
        dataUrl: `data:audio/wav;base64,${Buffer.from(converted).toString("base64")}`,
        filename,
        mime: "audio/wav",
        sizeBytes: converted.length,
        absolutePath,
        source,
      });
    }
    if (converted && converted.length > AUDIO_INPUT_MAX_BYTES) {
      return resolvedPathReferenceAttachment(attachment, attachmentPath, {
        filename,
        mime: attachment.mimeType ?? "application/octet-stream",
        source,
        reason: "audio_too_large",
      });
    }
    return resolvedPathReferenceAttachment(attachment, attachmentPath, {
      filename,
      mime: attachment.mimeType ?? "application/octet-stream",
      source,
      reason: "audio_format_unsupported",
    });
  }
  let read: Awaited<ReturnType<FileSystemPort["readBinaryFile"]>>;
  try {
    read = await options.fileSystemPort.readBinaryFile(
      { path: absolutePath, maxBytes: AUDIO_INPUT_MAX_BYTES, trace: options.traceContext },
      { signal: options.abortSignal },
    );
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "too_large") {
      return resolvedPathReferenceAttachment(attachment, attachmentPath, {
        filename,
        mime,
        source,
        reason: "audio_too_large",
      });
    }
    return resolvedPlaceholderAttachment(attachment, attachmentPath, "attachment_read_failed", { filename, mime, source });
  }
  if (read.bytesRead === 0) {
    return resolvedPlaceholderAttachment(attachment, attachmentPath, "attachment_audio_invalid", {
      filename,
      mime,
      sizeBytes: read.sizeBytes,
      source,
    });
  }
  const dataUrl = `data:${mime};base64,${Buffer.from(read.content).toString("base64")}`;
  return audioBlock(attachment, index, options, {
    dataUrl,
    filename,
    mime,
    sizeBytes: read.sizeBytes,
    absolutePath,
    sha256: read.revision?.hash,
    source,
  });
}

/** An inline `data:audio/...;base64,` attachment (web composer), with the same limits. */
export async function resolveInlineAudioAttachment(
  attachment: TurnAttachment,
  index: number,
  options: Omit<InlineMediaResolverOptions, "existingArtifactUri">,
): Promise<ResolvedTurnAttachment | undefined> {
  const match = /^data:([^;,]+);base64,(.*)$/is.exec(attachment.content ?? "");
  const mime = normalizeAudioMime(match?.[1] ?? attachment.mimeType);
  const payload = match?.[2];
  if (!match?.[1]?.toLowerCase().startsWith("audio/") || payload === undefined) return undefined;
  const filename = attachment.filename ?? attachment.path ?? `attachment-${index + 1}`;
  if (!mime) {
    const extension = inlineConvertibleExtension(match[1]!, filename);
    if (extension && payload !== undefined && isStrictBase64Payload(payload) && base64PayloadByteLength(payload) <= AUDIO_INPUT_MAX_BYTES) {
      const converted = await transcodeAudioBytesToWav(new Uint8Array(Buffer.from(payload, "base64")), extension, options.abortSignal);
      if (converted && converted.length > 0 && converted.length <= AUDIO_INPUT_MAX_BYTES) {
        return audioBlock(attachment, index, options, {
          dataUrl: `data:audio/wav;base64,${Buffer.from(converted).toString("base64")}`,
          filename,
          mime: "audio/wav",
          sizeBytes: converted.length,
        });
      }
    }
    return resolvedPlaceholderAttachment(attachment, filename, "attachment_audio_format_unsupported", { filename });
  }
  if (!isStrictBase64Payload(payload) || base64PayloadByteLength(payload) > AUDIO_INPUT_MAX_BYTES) {
    return resolvedPlaceholderAttachment(attachment, filename, "attachment_audio_invalid", { filename, mime });
  }
  return audioBlock(attachment, index, options, {
    dataUrl: `data:${mime};base64,${payload}`,
    filename,
    mime,
    sizeBytes: base64PayloadByteLength(payload),
  });
}

/** The file extension to convert an inline M4A or FLAC attachment with, or undefined. */
function inlineConvertibleExtension(mediaType: string, filename: string): string | undefined {
  const type = mediaType.toLowerCase();
  if (type === "audio/flac" || type === "audio/x-flac") return ".flac";
  if (type === "audio/mp4" || type === "audio/x-m4a" || type === "audio/m4a" || type === "audio/aac") return ".m4a";
  return isTranscodableAudioPath(filename) ? filename.slice(filename.lastIndexOf(".")).toLowerCase() : undefined;
}

async function audioBlock(
  attachment: TurnAttachment,
  index: number,
  options: Omit<InlineMediaResolverOptions, "existingArtifactUri">,
  file: {
    dataUrl: string;
    filename: string;
    mime: AudioInputMimeType;
    sizeBytes: number;
    absolutePath?: string;
    sha256?: string;
    source?: FilePartSource;
  },
): Promise<ResolvedTurnAttachment> {
  const resource = await persistAttachmentDataUrl(file.dataUrl, index, file.mime, {
    abortSignal: options.abortSignal,
    artifactStore: options.artifactStore,
    sessionId: options.sessionId,
    traceContext: options.traceContext,
    turnId: options.turnId,
  });
  return {
    contentBlock: {
      type: "file",
      mediaType: file.mime,
      name: file.filename,
      dataUrl: file.dataUrl,
      source: {
        id: `turn-attachment-${index + 1}`,
        kind: file.absolutePath ? "local_file" : "inline",
        mimeType: file.mime,
        ...(file.absolutePath ? { path: file.absolutePath } : {}),
        placeholder: attachment.path ?? file.filename,
        sizeBytes: file.sizeBytes,
        ...(file.sha256 ? { sha256: file.sha256 } : {}),
        ...(resource.metadata.artifactUri ? { uri: resource.metadata.artifactUri } : {}),
      },
    },
    filename: file.filename,
    metadata: {
      originalUrl: attachment.path,
      recoverability: resource.metadata.recoverability,
      ...(file.sha256 ? { sha256: file.sha256 } : {}),
      sizeBytes: file.sizeBytes,
      storageKind: resource.metadata.storageKind,
      ...(resource.metadata.artifactUri ? { artifactUri: resource.metadata.artifactUri } : {}),
    },
    mime: file.mime,
    ...(file.source ? { source: file.source } : {}),
    url: resource.url,
  };
}
