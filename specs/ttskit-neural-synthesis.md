# On-Device Neural Voice Synthesis via TTSKit

> **Status:** implemented as specified in [specs/neural-voice-synthesis.md](neural-voice-synthesis.md),
> which is the authoritative design. The earlier simulation removed on 2026-09-29 was not restored;
> the names below that came from it (`LiveVoiceConfig`, `liveVoiceModeService`,
> `tests/live-voice-mode.test.ts`) do not exist.

## Overview
Local on-device neural voice generation with pitch, speed, and emotion controls for agent spoken
feedback, with no cloud dependency. The model (Qwen3-TTS 1.7B on Core ML through Argmax's TTSKit)
is downloaded only when the user chooses **Download** in Settings → Voice → Neural voice.

## Where it lives
- Engine: `EngineNeuralSpeech`, `NeuralSpeechInstaller`, `TTSKitNeuralSpeechGenerator` and
  `NeuralSpeechAudio` in `packages/desktop/native/orvlet-engine/Sources/OrvletEngine/`, served by
  `EngineSpeechHost` on `/v1/audio/speech` and `/v1/audio/neural-speech`.
- Desktop: `OrvletEngineMediaService` neural-speech calls, Main's voice IPC, and Settings → Voice.
- Callers: Read aloud and voice mode, through `IPlatformService.synthesizeEngineSpeech`.

## Verification
See "Verification" in [specs/neural-voice-synthesis.md](neural-voice-synthesis.md).
