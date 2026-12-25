/**
 * Voice activity detection for conversation mode and the wake word (specs/voice-conversation.md,
 * "Voice activity and turn taking"). Pure: fed with the helper's ~100 ms level frames, it reports
 * when speech starts and when the user paused. No audio, no timers, no I/O.
 */

export interface VoiceActivityOptions {
  /** Consecutive voiced frames that start speech. */
  onsetFrames?: number;
  /** Consecutive unvoiced frames after speech that end it (the pause that sends an utterance). */
  endFrames?: number;
  /** Longest utterance; continuous speech is ended here. */
  maxUtteranceMs?: number;
}

export type VoiceActivityEvent =
  | { type: "speechStart"; at: number }
  | { type: "speechEnd"; startedAt: number; endedAt: number };

export interface VoiceActivityDetector {
  /** One level frame: its RMS level in dBFS and the time it was received (ms). */
  push(db: number, atMs: number): VoiceActivityEvent[];
  /** Native ANE SpeechDetector speech transition event. */
  syncActivity(speaking: boolean, atMs: number): VoiceActivityEvent[];
  /** Forgets the current utterance (the noise floor is kept). */
  reset(): void;
  readonly speaking: boolean;
  readonly noiseFloor: number;
}

export const VOICE_ACTIVITY_DEFAULTS = {
  onsetFrames: 2,
  endFrames: 8,
  maxUtteranceMs: 60_000,
  initialFloorDb: -60,
  minFloorDb: -100,
  floorRisePerFrameDb: 0.05,
  marginDb: 15,
  minThresholdDb: -60,
  maxThresholdDb: -30,
} as const;

/** The level a frame must exceed to count as speech. */
export function voicedThreshold(noiseFloor: number): number {
  const { marginDb, minThresholdDb, maxThresholdDb } = VOICE_ACTIVITY_DEFAULTS;
  return Math.min(maxThresholdDb, Math.max(minThresholdDb, noiseFloor + marginDb));
}

export function createVoiceActivityDetector(options: VoiceActivityOptions = {}): VoiceActivityDetector {
  const onsetFrames = options.onsetFrames ?? VOICE_ACTIVITY_DEFAULTS.onsetFrames;
  const endFrames = options.endFrames ?? VOICE_ACTIVITY_DEFAULTS.endFrames;
  const maxUtteranceMs = options.maxUtteranceMs ?? VOICE_ACTIVITY_DEFAULTS.maxUtteranceMs;
  let floor: number = VOICE_ACTIVITY_DEFAULTS.initialFloorDb;
  let speaking = false;
  let voicedRun = 0;
  let firstVoicedAt = 0;
  let silentRun = 0;
  let lastVoicedAt = 0;
  let startedAt = 0;

  const reset = () => {
    speaking = false;
    voicedRun = 0;
    silentRun = 0;
  };

  return {
    get speaking() {
      return speaking;
    },
    get noiseFloor() {
      return floor;
    },
    reset,
    syncActivity(nextSpeaking, atMs) {
      if (nextSpeaking) {
        if (!speaking) {
          speaking = true;
          startedAt = atMs;
          lastVoicedAt = atMs;
          voicedRun = 0;
          silentRun = 0;
          return [{ type: "speechStart", at: atMs }];
        }
        lastVoicedAt = Math.max(lastVoicedAt, atMs);
        silentRun = 0;
        return [];
      }
      if (speaking) {
        const endedAt = Math.max(startedAt, atMs);
        const start = startedAt;
        reset();
        return [{ type: "speechEnd", startedAt: start, endedAt }];
      }
      voicedRun = 0;
      return [];
    },
    push(rawDb, atMs) {
      const db = Number.isFinite(rawDb) ? Math.max(VOICE_ACTIVITY_DEFAULTS.minFloorDb, Math.min(0, rawDb)) : -100;
      const voiced = db > voicedThreshold(floor);
      // The floor follows quiet frames at once and rises slowly otherwise, so a louder room is learned
      // over time while speech itself barely moves it.
      floor = db < floor ? Math.max(VOICE_ACTIVITY_DEFAULTS.minFloorDb, db) : floor + VOICE_ACTIVITY_DEFAULTS.floorRisePerFrameDb;
      const events: VoiceActivityEvent[] = [];
      if (!speaking) {
        if (voiced) {
          if (voicedRun === 0) firstVoicedAt = atMs;
          voicedRun += 1;
          if (voicedRun >= onsetFrames) {
            speaking = true;
            startedAt = firstVoicedAt;
            lastVoicedAt = atMs;
            silentRun = 0;
            events.push({ type: "speechStart", at: startedAt });
          }
        } else {
          voicedRun = 0;
        }
        return events;
      }
      if (voiced) {
        silentRun = 0;
        lastVoicedAt = atMs;
      } else {
        silentRun += 1;
      }
      if (silentRun >= endFrames || atMs - startedAt >= maxUtteranceMs) {
        events.push({ type: "speechEnd", startedAt, endedAt: lastVoicedAt });
        reset();
      }
      return events;
    },
  };
}
