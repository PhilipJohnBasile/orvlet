import {
  clearVoiceCameraFrames,
  createVoiceCameraFrameBuffer,
  pushVoiceCameraFrame,
  readVoiceCameraFrames,
  type VoiceCameraFrame,
} from "./voiceCameraFrameBufferV153Row1216.js";

export const VOICE_CAMERA_CAPTURE_INTERVAL_MS = 1_000;
/**
 * How long the camera may take to deliver its first picture. A live track that never delivers one
 * (seen with Chromium's capture while the GPU process is off) fails the start instead of leaving the
 * panel in "starting"; voice mode keeps listening.
 */
export const VOICE_CAMERA_FIRST_FRAME_TIMEOUT_MS = 10_000;

export interface VoiceCameraCaptureSession {
  stream: MediaStream;
  readFrames(): readonly VoiceCameraFrame[];
  stop(): void;
}

export interface VoiceCameraCaptureDependencies {
  getUserMedia(): Promise<MediaStream>;
  createVideo(): HTMLVideoElement;
  createCanvas(): HTMLCanvasElement;
  setInterval(callback: () => void, delayMs: number): ReturnType<typeof setInterval>;
  clearInterval(timer: ReturnType<typeof setInterval>): void;
  now(): number;
  /** Defaults to the global timer; tests inject one. */
  setTimeout?(callback: () => void, delayMs: number): unknown;
}

export function createBrowserVoiceCameraCaptureDependencies(): VoiceCameraCaptureDependencies {
  return {
    getUserMedia: () => {
      if (!navigator.mediaDevices?.getUserMedia)
        throw new Error("Camera access is not available in this window.");
      return navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: { ideal: "user" } },
      });
    },
    createVideo: () => document.createElement("video"),
    createCanvas: () => document.createElement("canvas"),
    setInterval: (callback, delayMs) => globalThis.setInterval(callback, delayMs),
    clearInterval: (timer) => globalThis.clearInterval(timer),
    now: Date.now,
  };
}

/** Opens the granted camera stream and retains at most three resized JPEG samples in memory. */
export async function startVoiceCameraCapture(
  dependencies: VoiceCameraCaptureDependencies = createBrowserVoiceCameraCaptureDependencies(),
  onCaptureError?: () => void,
): Promise<VoiceCameraCaptureSession> {
  const stream = await dependencies.getUserMedia();
  const video = dependencies.createVideo();
  const buffer = createVoiceCameraFrameBuffer();
  let timer: ReturnType<typeof setInterval> | null = null;
  let stopped = false;
  video.muted = true;
  video.playsInline = true;
  video.srcObject = stream;

  const release = (): void => {
    if (stopped) return;
    stopped = true;
    if (timer !== null) dependencies.clearInterval(timer);
    timer = null;
    for (const track of stream.getTracks()) track.stop();
    video.pause();
    video.srcObject = null;
    clearVoiceCameraFrames(buffer);
  };

  try {
    const wait = dependencies.setTimeout ?? ((callback: () => void, delayMs: number) => globalThis.setTimeout(callback, delayMs));
    await Promise.race([
      video.play(),
      new Promise<never>((_resolve, reject) => {
        wait(() => reject(new Error("The camera delivered no picture.")), VOICE_CAMERA_FIRST_FRAME_TIMEOUT_MS);
      }),
    ]);
  } catch (error) {
    release();
    throw error;
  }

  const capture = (): void => {
    if (stopped || video.readyState < 2 || video.videoWidth < 1 || video.videoHeight < 1) return;
    try {
      const scale = Math.min(1, 640 / video.videoWidth, 640 / video.videoHeight);
      const width = Math.max(1, Math.round(video.videoWidth * scale));
      const height = Math.max(1, Math.round(video.videoHeight * scale));
      const canvas = dependencies.createCanvas();
      canvas.width = width;
      canvas.height = height;
      const context = canvas.getContext("2d");
      if (!context) throw new Error("Camera frame processing is unavailable.");
      context.drawImage(video, 0, 0, width, height);
      const dataUrl = canvas.toDataURL("image/jpeg", 0.72);
      canvas.width = 0;
      canvas.height = 0;
      const dataBase64 = /^data:image\/jpeg;base64,([A-Za-z0-9+/]+={0,2})$/u.exec(dataUrl)?.[1];
      if (!dataBase64) throw new Error("A camera frame could not be encoded.");
      pushVoiceCameraFrame(buffer, {
        mimeType: "image/jpeg",
        dataBase64,
        width,
        height,
        capturedAt: dependencies.now(),
      });
    } catch {
      release();
      onCaptureError?.();
    }
  };

  capture();
  if (stopped) throw new Error("Camera frames could not be captured.");
  timer = dependencies.setInterval(capture, VOICE_CAMERA_CAPTURE_INTERVAL_MS);
  return {
    stream,
    readFrames: () => readVoiceCameraFrames(buffer),
    stop: release,
  };
}
