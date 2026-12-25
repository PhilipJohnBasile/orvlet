export type VoiceCameraAccessResult =
  | { ok: true }
  | { ok: false; code: "session_ended" | "permission_denied" | "not_supported"; message: string };

export type CameraAuthorizationStatus =
  | "granted"
  | "not-determined"
  | "denied"
  | "restricted"
  | "unknown";

/** Main asks macOS only for a live owner request, then rechecks the voice-session lease after the prompt. */
export async function authorizeVoiceCamera(input: {
  isActiveVoiceSession(): boolean;
  getAccessStatus(): CameraAuthorizationStatus;
  askForAccess(): Promise<boolean>;
  grant(): void;
}): Promise<VoiceCameraAccessResult> {
  if (!input.isActiveVoiceSession()) {
    return {
      ok: false,
      code: "session_ended",
      message: "Voice mode ended before camera access could start.",
    };
  }

  let granted: boolean;
  try {
    const status = input.getAccessStatus();
    if (status === "granted") granted = true;
    else if (status === "not-determined") granted = await input.askForAccess();
    else if (status === "denied" || status === "restricted") {
      return {
        ok: false,
        code: "permission_denied",
        message:
          "Camera access is denied. Enable it in System Settings → Privacy & Security → Camera, then try again.",
      };
    } else {
      return {
        ok: false,
        code: "not_supported",
        message: "Camera access is not available on this device.",
      };
    }
  } catch {
    return {
      ok: false,
      code: "not_supported",
      message: "Camera access could not be checked on this device.",
    };
  }

  if (!granted) {
    return {
      ok: false,
      code: "permission_denied",
      message:
        "Camera access was not granted. Voice mode will keep listening without camera context.",
    };
  }
  if (!input.isActiveVoiceSession()) {
    return {
      ok: false,
      code: "session_ended",
      message: "Voice mode ended before camera access could start.",
    };
  }
  input.grant();
  return { ok: true };
}

/**
 * The renderer's camera start/stop commands (specs/voice-camera-context-v153-row-1216.md). Main
 * grants the video-only lease only to the window that owns the active voice conversation, and a
 * stop names the session it revokes so a stale stop cannot end a newer lease.
 */
export function createVoiceCameraCommands(deps: {
  ownsActiveConversation(ownerId: number, sessionId: string): boolean | Promise<boolean>;
  getAccessStatus(): CameraAuthorizationStatus;
  askForAccess(): Promise<boolean>;
  grant(ownerId: number, sessionId: string): void;
  revoke(ownerId: number, sessionId: string): void;
}): {
  start(ownerId: number, sessionId: string): Promise<VoiceCameraAccessResult>;
  stop(ownerId: number, sessionId: string): { ok: true };
} {
  return {
    async start(ownerId, sessionId) {
      // The ownership answer may be asynchronous; it is read again after the OS prompt.
      let active = await deps.ownsActiveConversation(ownerId, sessionId);
      return authorizeVoiceCamera({
        isActiveVoiceSession: () => active,
        getAccessStatus: deps.getAccessStatus,
        askForAccess: async () => {
          const granted = await deps.askForAccess();
          active = await deps.ownsActiveConversation(ownerId, sessionId);
          return granted;
        },
        grant: () => deps.grant(ownerId, sessionId),
      });
    },
    stop(ownerId, sessionId) {
      deps.revoke(ownerId, sessionId);
      return { ok: true };
    },
  };
}
