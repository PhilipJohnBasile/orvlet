/**
 * Starts and stops the wake-word listener as its conditions change (specs/voice-conversation.md,
 * "Wake word"). Free of Electron imports: Main feeds it window, lock and sleep changes. It never asks
 * for a permission; it only reads the voice status.
 */
import type { VoiceMicPurpose, VoiceWakeWordRecognizer, VoiceWakeWordState } from "@orvlet/shared";
import type { VoiceController } from "./voiceController.js";
import { shouldListenForWakeWord, WAKE_WORD_COOLDOWN_MS } from "./voiceWakeWord.js";

/** After the listener failed, wait this long before trying again. */
export const WAKE_WORD_ERROR_BACKOFF_MS = 30_000;
/** Changes are coalesced; a session that just ended gets this long before the listener returns. */
const REFRESH_DELAY_MS = 500;

export interface WakeWordManagerOptions {
  controller: Pick<VoiceController, "startWakeListening" | "stopWakeListening" | "micPurpose" | "getStatus">;
  readEnabled(): Promise<boolean>;
  /** What hears the phrase (the chosen transcription engine). Absent: the on-device recognizer. */
  readRecognizer?(): Promise<VoiceWakeWordRecognizer>;
  windowCount(): number;
  /** Unpackaged test mode with an audio file and scripted transcripts. */
  testInput: boolean;
  /** The phrase was heard: show the target window and start voice mode there. */
  onDetected(): void;
  onStateChange(state: VoiceWakeWordState): void;
  now?: () => number;
  logger: { info(message: string): void; warn(message: string): void };
}

export interface WakeWordManager {
  /** Re-evaluates now (setting changed, window opened or closed). */
  refresh(restartCapture?: boolean): Promise<void>;
  /** Re-evaluates shortly (coalesced). */
  scheduleRefresh(delayMs?: number): void;
  setScreenLocked(locked: boolean): void;
  setSuspended(suspended: boolean): void;
  /** The controller's microphone purpose changed. */
  micPurposeChanged(purpose: VoiceMicPurpose | null): void;
  state(): VoiceWakeWordState;
  dispose(): Promise<void>;
}

export function createWakeWordManager(options: WakeWordManagerOptions): WakeWordManager {
  const now = options.now ?? Date.now;
  let screenLocked = false;
  let suspended = false;
  let lastDetectionAt: number | null = null;
  let retryAfter = 0;
  let current: VoiceWakeWordState = "off";
  let disposed = false;
  let queue: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;

  const report = (state: VoiceWakeWordState) => {
    if (state === current) return;
    current = state;
    options.onStateChange(state);
  };

  const handlers = {
    onDetected: () => {
      lastDetectionAt = now();
      report("paused");
      options.onDetected();
      scheduleRefresh(WAKE_WORD_COOLDOWN_MS + 50);
    },
    onEnded: (error: boolean) => {
      if (error) {
        retryAfter = now() + WAKE_WORD_ERROR_BACKOFF_MS;
        options.logger.warn("[voice] wake word listener ended with an error; retrying later");
        scheduleRefresh(WAKE_WORD_ERROR_BACKOFF_MS + 50);
      } else {
        scheduleRefresh();
      }
    },
  };

  async function evaluate(restartCapture: boolean): Promise<void> {
    if (disposed) return;
    const enabled = await options.readEnabled().catch(() => false);
    const purpose = options.controller.micPurpose();
    if (!enabled) {
      if (purpose === "wakeWord") await options.controller.stopWakeListening();
      report("off");
      return;
    }
    const status = await options.controller.getStatus();
    const recognizer = (await options.readRecognizer?.().catch(() => "onDevice" as const)) ?? "onDevice";
    if (disposed) return;
    const livePurpose = options.controller.micPurpose();
    let state = shouldListenForWakeWord({
      enabled,
      supported: status.supported,
      microphone: status.microphone,
      language: status.language?.availability ?? null,
      recognizer,
      testInput: options.testInput,
      windowCount: options.windowCount(),
      screenLocked,
      suspended,
      sessionActive: livePurpose === "dictation" || livePurpose === "conversation",
      now: now(),
      lastDetectionAt,
    });
    if (state === "listening" && now() < retryAfter) state = "paused";
    // Paused only by the cooldown or the error backoff: look again when it is over.
    const waitMs = Math.max(retryAfter - now(), lastDetectionAt === null ? 0 : lastDetectionAt + WAKE_WORD_COOLDOWN_MS - now());
    if (state === "paused" && waitMs > 0) scheduleRefresh(waitMs + 50);
    if (state === "listening") {
      if (restartCapture && livePurpose === "wakeWord") await options.controller.stopWakeListening();
      if (disposed) return;
      const purposeAfterStop = options.controller.micPurpose();
      if (purposeAfterStop === null) {
        const started = await options.controller.startWakeListening(handlers);
        if (!started && options.controller.micPurpose() !== "wakeWord") state = "paused";
      } else if (purposeAfterStop !== "wakeWord") {
        state = "paused";
      }
    } else if (livePurpose === "wakeWord") {
      await options.controller.stopWakeListening();
    }
    if (!disposed) report(state);
  }

  const refresh = (restartCapture = false): Promise<void> => {
    const run = queue.then(() => evaluate(restartCapture)).catch((error: unknown) => {
      options.logger.warn(`[voice] wake word refresh failed: ${error instanceof Error ? error.message : String(error)}`);
    });
    queue = run;
    return run;
  };

  function scheduleRefresh(delayMs = REFRESH_DELAY_MS): void {
    if (disposed) return;
    if (timer) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = null;
      void refresh();
    }, delayMs);
    timer.unref?.();
  }

  return {
    refresh,
    scheduleRefresh,
    setScreenLocked(locked) {
      screenLocked = locked;
      void refresh();
    },
    setSuspended(value) {
      suspended = value;
      void refresh();
    },
    micPurposeChanged(purpose) {
      // An explicit session started: the listener has already been released; show "paused".
      if (purpose === "dictation" || purpose === "conversation") {
        if (current === "listening") report("paused");
        return;
      }
      if (purpose === null) scheduleRefresh();
    },
    state: () => current,
    async dispose() {
      disposed = true;
      if (timer) clearTimeout(timer);
      if (options.controller.micPurpose() === "wakeWord") await options.controller.stopWakeListening();
    },
  };
}
