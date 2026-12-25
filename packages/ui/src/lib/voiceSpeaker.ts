// The reply speech queue of voice conversation mode (specs/voice-conversation.md, "Speaking the
// reply"): speaks sentences in order with the Read aloud voice (an Orvlet Engine voice rendered on
// this Mac, or a local system voice) and stops at once on barge-in. Text never leaves the Mac.
import { pickLocalVoice, stopReadAloud, type EngineSpeechRender, type ReadAloudPlayer } from "@/v4/readAloud.js";

/** Speaks one sentence; `speak` settles when it ended, failed or was stopped. */
export interface SpeechBackend {
  speak(text: string): Promise<void>;
  stop(): void;
}

export interface VoiceSpeaker {
  enqueue(text: string): void;
  /** Stops speaking and drops everything queued. */
  stop(): void;
  readonly idle: boolean;
}

/**
 * `onStart` runs as each sentence begins; `onIdle` when the queue has drained after speaking.
 * `onError` runs once when a sentence could not be spoken; the queue is then dropped.
 */
export function createVoiceSpeaker(options: {
  backend: SpeechBackend;
  onStart(text: string): void;
  onIdle(): void;
  onError?(message: string): void;
}): VoiceSpeaker {
  const queue: string[] = [];
  let speaking = false;
  let generation = 0;

  const next = (): void => {
    const text = queue.shift();
    if (text === undefined) {
      if (speaking) {
        speaking = false;
        options.onIdle();
      }
      return;
    }
    speaking = true;
    const run = generation;
    options.onStart(text);
    options.backend.speak(text).then(
      () => {
        if (run === generation) next();
      },
      (error: unknown) => {
        if (run !== generation) return;
        queue.length = 0;
        options.onError?.(error instanceof Error ? error.message : String(error));
        next();
      },
    );
  };

  return {
    enqueue(text) {
      const trimmed = text.trim();
      if (!trimmed) return;
      queue.push(trimmed);
      if (!speaking) next();
    },
    stop() {
      generation += 1;
      queue.length = 0;
      speaking = false;
      options.backend.stop();
    },
    get idle() {
      return !speaking && queue.length === 0;
    },
  };
}

/** A local system voice (`localService` only), or null when this window has none. */
export function createLocalSpeechBackend(language: string): SpeechBackend | null {
  const synthesis = typeof window !== "undefined" && "speechSynthesis" in window ? window.speechSynthesis : null;
  const voice = synthesis ? pickLocalVoice(synthesis.getVoices(), language) : null;
  if (!synthesis || !voice) return null;
  let settle: (() => void) | null = null;
  return {
    speak: (text) =>
      new Promise<void>((resolve) => {
        // Read aloud and voice mode share the system voice: one speaks at a time.
        stopReadAloud();
        const utterance = new SpeechSynthesisUtterance(text);
        utterance.voice = voice;
        utterance.lang = voice.lang;
        const done = () => {
          if (settle === done) settle = null;
          resolve();
        };
        settle = done;
        utterance.onend = done;
        utterance.onerror = done;
        synthesis.speak(utterance);
      }),
    stop: () => {
      synthesis.cancel();
      settle?.();
    },
  };
}

/** An Orvlet Engine voice: each sentence is rendered as WAV by Main and played from a blob URL. */
export function createEngineSpeechBackend(
  render: EngineSpeechRender,
  createPlayer: (audio: Uint8Array) => ReadAloudPlayer,
): SpeechBackend {
  let player: ReadAloudPlayer | null = null;
  let renderController: AbortController | null = null;
  let stopped = 0;
  return {
    async speak(text) {
      const run = stopped;
      stopReadAloud();
      const controller = new AbortController();
      renderController = controller;
      const result = await render(text, 1, controller.signal).finally(() => {
        if (renderController === controller) renderController = null;
      });
      if (run !== stopped) return;
      if (!result.ok) throw new Error(result.message);
      player = createPlayer(result.audio);
      try {
        await player.play();
      } finally {
        player = null;
      }
    },
    stop() {
      stopped += 1;
      renderController?.abort();
      renderController = null;
      player?.stop();
      player = null;
    },
  };
}
