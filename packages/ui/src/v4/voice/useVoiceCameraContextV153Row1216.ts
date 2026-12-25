import { useCallback, useEffect, useRef, useState } from "react";
import {
  startVoiceCameraCapture,
  type VoiceCameraCaptureSession,
} from "@/lib/voiceCameraCaptureSessionV153Row1216.js";
import type { VoiceCameraFrame } from "@/lib/voiceCameraFrameBufferV153Row1216.js";

interface VoiceCameraPermissionResult {
  ok: boolean;
  message?: string;
}

interface VoiceCameraPlatformBridge {
  startVoiceCamera?(sessionId: string): Promise<VoiceCameraPermissionResult>;
  stopVoiceCamera?(sessionId: string): Promise<unknown>;
}

export type VoiceCameraPhase = "off" | "starting" | "active" | "error";

export interface VoiceCameraContextApi {
  phase: VoiceCameraPhase;
  message: string | null;
  available: boolean;
  stream: MediaStream | null;
  start(): void;
  stop(): void;
  readFrames(): readonly VoiceCameraFrame[];
}

interface ActiveCamera {
  sessionId: string;
  taskSessionId: string;
  capture: VoiceCameraCaptureSession;
  track: MediaStreamTrack;
  onEnded: EventListener;
}

export function useVoiceCameraContext(options: {
  sessionId: string | null;
  taskSessionId: string | null;
  voiceActive: boolean;
  platform: VoiceCameraPlatformBridge | undefined;
}): VoiceCameraContextApi {
  const activeSessionId = options.voiceActive ? options.sessionId : null;
  const available = Boolean(
    activeSessionId &&
    options.taskSessionId &&
    options.platform &&
    options.platform.startVoiceCamera &&
    options.platform.stopVoiceCamera &&
    typeof navigator !== "undefined" &&
    navigator.mediaDevices?.getUserMedia,
  );
  const [state, setState] = useState<{
    phase: VoiceCameraPhase;
    message: string | null;
    stream: MediaStream | null;
  }>({
    phase: "off",
    message: null,
    stream: null,
  });
  const stateRef = useRef(state);
  stateRef.current = state;
  const activeSessionRef = useRef(activeSessionId);
  activeSessionRef.current = activeSessionId;
  const taskSessionRef = useRef(options.taskSessionId);
  taskSessionRef.current = options.taskSessionId;
  const platformRef = useRef(options.platform);
  platformRef.current = options.platform;
  const attemptRef = useRef(0);
  const pendingSessionRef = useRef<string | null>(null);
  const pendingTaskSessionRef = useRef<string | null>(null);
  const cameraRef = useRef<ActiveCamera | null>(null);
  const mountedRef = useRef(false);

  const updateState = useCallback((next: typeof state) => {
    stateRef.current = next;
    if (mountedRef.current) setState(next);
  }, []);

  const stopCamera = useCallback(
    async (errorMessage?: string): Promise<void> => {
      attemptRef.current += 1;
      const camera = cameraRef.current;
      cameraRef.current = null;
      const sessionId = camera?.sessionId ?? pendingSessionRef.current;
      pendingSessionRef.current = null;
      pendingTaskSessionRef.current = null;
      if (camera) {
        camera.track.removeEventListener("ended", camera.onEnded);
        camera.capture.stop();
      }
      if (sessionId) {
        try {
          await platformRef.current?.stopVoiceCamera?.(sessionId);
        } catch {
          // A closed or stale window cannot keep camera permission alive in Main.
        }
      }
      updateState({
        phase: errorMessage ? "error" : "off",
        message: errorMessage ?? null,
        stream: null,
      });
    },
    [updateState],
  );

  const stopRef = useRef(stopCamera);
  stopRef.current = stopCamera;

  const stop = useCallback(() => {
    void stopCamera();
  }, [stopCamera]);

  const readFrames = useCallback(
    () =>
      stateRef.current.phase === "active" &&
      cameraRef.current?.taskSessionId === taskSessionRef.current
        ? cameraRef.current.capture.readFrames()
        : [],
    [],
  );

  const start = useCallback(() => {
    const sessionId = activeSessionRef.current;
    const taskSessionId = taskSessionRef.current;
    const platform = platformRef.current;
    const startVoiceCamera = platform?.startVoiceCamera?.bind(platform);
    const stopVoiceCamera = platform?.stopVoiceCamera?.bind(platform);
    if (!sessionId || !taskSessionId || !startVoiceCamera || !stopVoiceCamera || !available) {
      updateState({
        phase: "error",
        message: "Camera is available only in desktop voice mode.",
        stream: null,
      });
      return;
    }
    if (stateRef.current.phase === "starting" || stateRef.current.phase === "active") return;
    const attempt = ++attemptRef.current;
    pendingSessionRef.current = sessionId;
    pendingTaskSessionRef.current = taskSessionId;
    updateState({ phase: "starting", message: null, stream: null });

    const isCurrent = (): boolean =>
      attemptRef.current === attempt &&
      activeSessionRef.current === sessionId &&
      taskSessionRef.current === taskSessionId;
    void (async () => {
      let permission: VoiceCameraPermissionResult;
      try {
        permission = await startVoiceCamera(sessionId);
      } catch {
        if (isCurrent()) {
          pendingSessionRef.current = null;
          pendingTaskSessionRef.current = null;
          updateState({
            phase: "error",
            message: "Camera permission could not be checked. Voice mode is still listening.",
            stream: null,
          });
        }
        return;
      }
      if (!isCurrent()) {
        if (permission.ok) void stopVoiceCamera(sessionId).catch(() => undefined);
        return;
      }
      if (!permission.ok) {
        pendingSessionRef.current = null;
        pendingTaskSessionRef.current = null;
        updateState({
          phase: "error",
          message:
            permission.message ?? "Camera access was not granted. Voice mode is still listening.",
          stream: null,
        });
        return;
      }

      let capture: VoiceCameraCaptureSession;
      try {
        capture = await startVoiceCameraCapture(undefined, () => {
          void stopCamera("Camera frames could not be captured. Voice mode is still listening.");
        });
      } catch {
        pendingSessionRef.current = null;
        pendingTaskSessionRef.current = null;
        await stopVoiceCamera(sessionId).catch(() => undefined);
        if (isCurrent()) {
          updateState({
            phase: "error",
            message: "Camera could not start. Voice mode is still listening.",
            stream: null,
          });
        }
        return;
      }
      if (!isCurrent()) {
        capture.stop();
        pendingSessionRef.current = null;
        pendingTaskSessionRef.current = null;
        await stopVoiceCamera(sessionId).catch(() => undefined);
        return;
      }
      const track = capture.stream.getVideoTracks()[0];
      if (!track) {
        capture.stop();
        pendingSessionRef.current = null;
        pendingTaskSessionRef.current = null;
        await stopVoiceCamera(sessionId).catch(() => undefined);
        updateState({
          phase: "error",
          message: "No camera video stream is available. Voice mode is still listening.",
          stream: null,
        });
        return;
      }
      pendingSessionRef.current = null;
      pendingTaskSessionRef.current = null;
      const onEnded: EventListener = () => {
        void stopCamera("The camera stopped. Voice mode is still listening.");
      };
      track.addEventListener("ended", onEnded, { once: true });
      cameraRef.current = { sessionId, taskSessionId, capture, track, onEnded };
      updateState({ phase: "active", message: null, stream: capture.stream });
    })();
  }, [available, stopCamera, updateState]);

  useEffect(() => {
    const camera = cameraRef.current;
    const pendingSessionId = pendingSessionRef.current;
    const pendingTaskSessionId = pendingTaskSessionRef.current;
    if (
      camera &&
      (camera.sessionId !== activeSessionId || camera.taskSessionId !== options.taskSessionId)
    )
      void stopCamera();
    else if (
      pendingSessionId &&
      (pendingSessionId !== activeSessionId || pendingTaskSessionId !== options.taskSessionId)
    )
      void stopCamera();
    else if (!activeSessionId && stateRef.current.phase !== "off") void stopCamera();
  }, [activeSessionId, options.taskSessionId, stopCamera]);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      void stopRef.current();
    };
  }, []);

  return {
    phase: state.phase,
    message: state.message,
    available,
    stream: state.stream,
    start,
    stop,
    readFrames,
  };
}
