// Read on an audio file (specs/orvlet-engine-audio-input.md, "Audio from tools", row 1759): WAV and MP3 are
// returned as they are, M4A and FLAC converted to WAV, and the result reaches an audio-capable model as
// audio; a model without audio input gets the usual "does not support audio input" note instead.
import {
  CoreErrorType,
  createCoreError,
  isFileSystemPortError,
  type ReadAudioOutput,
  type TraceContext,
} from "@orvlet/contracts";
import { AUDIO_INPUT_MAX_BYTES, inferAudioMimeFromPath } from "../../runtime/helpers/audio-formats.js";
import { isTranscodableAudioPath, transcodeAudioFileToWav } from "../../runtime/helpers/audio-transcode.js";
import type { ToolExecutionContext } from "../types.js";

/** Whether Read treats this path as audio. */
export function isReadableAudioPath(path: string): boolean {
  return inferAudioMimeFromPath(path) !== undefined || isTranscodableAudioPath(path);
}

function fail(message: string, code: string, filePath: string, context: ToolExecutionContext): never {
  throw createCoreError(CoreErrorType.ToolExecutionFailed, message, {
    context: { code, filePath, toolCallId: context.toolCallId, toolName: "Read" },
    recoverable: true,
  });
}

export async function readAudioFile(filePath: string, context: ToolExecutionContext): Promise<ReadAudioOutput> {
  const fileSystemPort = context.fileSystemPort;
  if (!fileSystemPort) {
    throw createCoreError(CoreErrorType.ConfigurationError, "FileSystemPort is not configured for Read tool", {
      context: { toolCallId: context.toolCallId, toolName: "Read" },
      recoverable: false,
    });
  }
  const trace = { traceId: context.traceId, spanId: context.spanId, parentSpanId: context.parentSpanId, sessionId: context.sessionId, turnId: context.turnId } as unknown as TraceContext;
  const direct = inferAudioMimeFromPath(filePath);
  let read;
  try {
    read = await fileSystemPort.readBinaryFile({ path: filePath, maxBytes: direct ? AUDIO_INPUT_MAX_BYTES : 256 * 1024 * 1024, trace }, { signal: context.abortSignal });
  } catch (error) {
    if (isFileSystemPortError(error) && error.code === "too_large") {
      fail(`The audio file is larger than the ${AUDIO_INPUT_MAX_BYTES / (1024 * 1024)} MB audio input limit.`, "read_audio_too_large", filePath, context);
    }
    throw error;
  }
  if (read.bytesRead === 0) fail("Cannot read an empty audio file.", "read_audio_empty", filePath, context);
  if (direct) {
    return { type: "audio", base64: Buffer.from(read.content).toString("base64"), mimeType: direct, originalSize: read.sizeBytes };
  }
  const converted = await transcodeAudioFileToWav(filePath, context.abortSignal);
  if (!converted || converted.length === 0) {
    fail("This audio file could not be converted to WAV here; only WAV and MP3 can be read as audio on this host.", "read_audio_unconvertible", filePath, context);
  }
  if (converted.length > AUDIO_INPUT_MAX_BYTES) {
    fail(`The audio is ${Math.round(converted.length / (1024 * 1024))} MB as WAV, over the ${AUDIO_INPUT_MAX_BYTES / (1024 * 1024)} MB audio input limit.`, "read_audio_too_large", filePath, context);
  }
  const extension = filePath.slice(filePath.lastIndexOf(".") + 1).toLowerCase();
  return {
    type: "audio",
    base64: Buffer.from(converted).toString("base64"),
    mimeType: "audio/wav",
    originalSize: read.sizeBytes,
    convertedFrom: extension === "flac" ? "flac" : extension === "aac" ? "aac" : "m4a",
  };
}
