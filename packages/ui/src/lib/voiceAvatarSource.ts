// What the voice avatar shows, fed by voice mode's speech queue (specs/voice-avatar.md, "Data flow").
// One feed per voice conversation hook, owned by `useVoiceConversation`; the avatar only reads it.
// Engine speech gives the real audio of each sentence (its mouth track and the playing element's
// clock); a system voice gives no audio, so the avatar shows a still speaking mouth for it.
import { sentenceExpression, type AvatarExpression } from "@/lib/voiceAvatarExpression.js";
import { decodeWav, mouthTrack, type MouthTrack } from "@/lib/voiceAvatarMouth.js";
import type { SpeechBackend } from "@/lib/voiceSpeaker.js";
import type { ReadAloudPlayer } from "@/v4/readAloud.js";

export interface AvatarSpeechState {
  /** speaking: a sentence is being rendered or played; idle otherwise (also after barge-in and Stop). */
  phase: "idle" | "speaking";
  expression: AvatarExpression;
  expressionSource: "model" | "text" | null;
  /**
   * audio: the mouth follows the sentence's synthesized audio; pending: the sentence's audio is being
   * rendered; none: this voice gives no audio to follow (a system voice).
   */
  drive: "audio" | "pending" | "none";
  track: MouthTrack | null;
  /** Playback position of the current sentence in seconds, or null while it is not playing. */
  clock: (() => number) | null;
  /** Sentences started in this hook's lifetime (a change marks a new sentence). */
  sentence: number;
  /**
   * When the current sentence started speaking (the feed's clock, seconds): its audio's start, or the
   * sentence's start for a voice without audio. Times the opening gesture; null when idle.
   */
  startedAt: number | null;
}

export interface VoiceAvatarSource {
  get(): AvatarSpeechState;
  subscribe(listener: () => void): () => void;
}

export interface VoiceAvatarFeed extends VoiceAvatarSource {
  sentenceStarted(expression: AvatarExpression, source: "model" | "text", audio: boolean): void;
  audioStarted(track: MouthTrack | null, clock: () => number): void;
  audioEnded(): void;
  idle(): void;
}

const IDLE: AvatarSpeechState = { phase: "idle", expression: "neutral", expressionSource: null, drive: "none", track: null, clock: null, sentence: 0, startedAt: null };

/** The face's clock: the same `performance.now()` seconds the avatar animates with. */
const avatarNow = () => (typeof performance === "undefined" ? Date.now() : performance.now()) / 1000;

export function createVoiceAvatarFeed(now: () => number = avatarNow): VoiceAvatarFeed {
  let state = IDLE;
  const listeners = new Set<() => void>();
  const set = (next: AvatarSpeechState) => {
    state = next;
    for (const listener of listeners) listener();
  };
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    sentenceStarted(expression, source, audio) {
      set({ ...state, phase: "speaking", expression, expressionSource: source, drive: audio ? "pending" : "none", track: null, clock: null, sentence: state.sentence + 1, startedAt: now() });
    },
    audioStarted(track, clock) {
      if (state.phase !== "speaking") return;
      // The sentence's gesture starts with its voice, not while its audio was still being rendered.
      set({ ...state, drive: track ? "audio" : "none", track, clock, startedAt: now() });
    },
    audioEnded() {
      if (state.drive === "audio") set({ ...state, drive: "pending", track: null, clock: null });
    },
    idle() {
      if (state.phase === "idle") return;
      set({ ...state, phase: "idle", drive: "none", track: null, clock: null, startedAt: null });
    },
  };
}

/**
 * The speech backend with the avatar fed: each sentence's expression (a leading model label is
 * removed before it is spoken) and the end of speech. Barge-in and Stop call `stop`, which idles it.
 */
export function feedAvatarFromSpeech(backend: SpeechBackend, feed: VoiceAvatarFeed, options: { audio: boolean }): SpeechBackend {
  return {
    async speak(text) {
      const chosen = sentenceExpression(text);
      feed.sentenceStarted(chosen.expression, chosen.source, options.audio);
      try {
        await backend.speak(chosen.text);
      } finally {
        feed.audioEnded();
      }
    },
    stop() {
      backend.stop();
      feed.idle();
    },
  };
}

/** Hooks of an audio-element player (`createAudioElementPlayer`). */
export interface AudioPlayerHooks {
  onPlay?(element: HTMLAudioElement): void;
}

/**
 * A player factory for engine speech that also gives the avatar the sentence's mouth track (decoded
 * from the rendered WAV) and the playing element's clock.
 */
export function avatarAudioPlayerFactory(
  feed: VoiceAvatarFeed,
  base: (audio: Uint8Array, hooks?: AudioPlayerHooks) => ReadAloudPlayer,
): (audio: Uint8Array) => ReadAloudPlayer {
  return (audio) => {
    const decoded = decodeWav(audio);
    const track = decoded ? mouthTrack(decoded) : null;
    return base(audio, { onPlay: (element) => feed.audioStarted(track, () => element.currentTime) });
  };
}
