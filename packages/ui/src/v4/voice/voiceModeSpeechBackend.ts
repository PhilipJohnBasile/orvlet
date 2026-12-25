// The speech backend of voice mode (specs/voice-conversation.md, "Speaking the reply"): the Read aloud
// voice choice, with the voice avatar fed from it (specs/voice-avatar.md, "Data flow").
import { avatarAudioPlayerFactory, feedAvatarFromSpeech, type VoiceAvatarFeed } from "@/lib/voiceAvatarSource.js";
import { createEngineSpeechBackend, createLocalSpeechBackend, type SpeechBackend } from "@/lib/voiceSpeaker.js";
import type { SpeechRenderer, SpeechRendererRoute } from "@/v4/engineSpeechSelection.js";
import { createAudioElementPlayer } from "@/v4/readAloud.js";

export function createVoiceModeSpeechBackend(input: {
  /** The shared Read aloud renderer (Orvlet Engine voice, Kokoro or a voice profile); null for the system voice. */
  renderer: SpeechRenderer | null;
  locale: string;
  avatar: VoiceAvatarFeed;
}): { backend: SpeechBackend | null; route: SpeechRendererRoute | "systemVoice" | "none" } {
  const { renderer, avatar } = input;
  if (renderer) {
    const limit = renderer.route === "engineVoice" || renderer.route === "neuralVoice" ? 4_096 : 2_000;
    const engine = createEngineSpeechBackend(
      (text, speed, signal) => renderer.render(text.slice(0, limit), speed, signal),
      // The avatar follows each sentence's rendered audio (specs/voice-avatar.md, "Mouth").
      avatarAudioPlayerFactory(avatar, createAudioElementPlayer),
    );
    return { backend: feedAvatarFromSpeech(engine, avatar, { audio: true }), route: renderer.route };
  }
  const local = createLocalSpeechBackend(input.locale);
  return local ? { backend: feedAvatarFromSpeech(local, avatar, { audio: false }), route: "systemVoice" } : { backend: null, route: "none" };
}
