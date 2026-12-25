/** Bounded, in-memory camera frames for one active voice conversation. */

export const VOICE_CAMERA_FRAME_MAX_WIDTH_PX = 640;
export const VOICE_CAMERA_FRAME_MAX_HEIGHT_PX = 640;
export const VOICE_CAMERA_FRAME_MAX_BYTES = 300 * 1024;
export const VOICE_CAMERA_FRAME_MAX_BASE64_CHARS = Math.ceil(
  (VOICE_CAMERA_FRAME_MAX_BYTES / 3) * 4,
);
export const VOICE_CAMERA_FRAME_BUFFER_CAPACITY = 3;
export const VOICE_CAMERA_FRAME_MIN_INTERVAL_MS = 750;

export interface VoiceCameraFrame {
  mimeType: "image/jpeg";
  /** Base64 payload only; the data-URL prefix is never kept. */
  dataBase64: string;
  width: number;
  height: number;
  capturedAt: number;
}

export interface VoiceCameraFrameBuffer {
  frames: VoiceCameraFrame[];
}

export function createVoiceCameraFrameBuffer(): VoiceCameraFrameBuffer {
  return { frames: [] };
}

function validFrame(frame: VoiceCameraFrame): boolean {
  if (frame.mimeType !== "image/jpeg") return false;
  if (
    !Number.isInteger(frame.width) ||
    frame.width < 1 ||
    frame.width > VOICE_CAMERA_FRAME_MAX_WIDTH_PX
  )
    return false;
  if (
    !Number.isInteger(frame.height) ||
    frame.height < 1 ||
    frame.height > VOICE_CAMERA_FRAME_MAX_HEIGHT_PX
  )
    return false;
  if (!Number.isSafeInteger(frame.capturedAt) || frame.capturedAt < 0) return false;
  if (!frame.dataBase64 || frame.dataBase64.length > VOICE_CAMERA_FRAME_MAX_BASE64_CHARS)
    return false;
  if (!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(frame.dataBase64))
    return false;
  const padding = frame.dataBase64.endsWith("==") ? 2 : frame.dataBase64.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((frame.dataBase64.length * 3) / 4) - padding;
  return bytes > 0 && bytes <= VOICE_CAMERA_FRAME_MAX_BYTES;
}

/** Admit one validated sample; older, malformed and over-rate frames never enter the buffer. */
export function pushVoiceCameraFrame(
  buffer: VoiceCameraFrameBuffer,
  frame: VoiceCameraFrame,
): boolean {
  if (!validFrame(frame)) return false;
  const previous = buffer.frames.at(-1);
  if (previous && frame.capturedAt - previous.capturedAt < VOICE_CAMERA_FRAME_MIN_INTERVAL_MS)
    return false;
  buffer.frames.push({ ...frame });
  if (buffer.frames.length > VOICE_CAMERA_FRAME_BUFFER_CAPACITY) buffer.frames.shift();
  return true;
}

/** Returns a stable snapshot of the most recent frames for one utterance. */
export function readVoiceCameraFrames(buffer: VoiceCameraFrameBuffer): readonly VoiceCameraFrame[] {
  return buffer.frames.map((frame) => ({ ...frame }));
}

/** Drops camera pixels as soon as camera or voice mode stops. */
export function clearVoiceCameraFrames(buffer: VoiceCameraFrameBuffer): void {
  buffer.frames.length = 0;
}
