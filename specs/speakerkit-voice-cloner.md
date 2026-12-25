# Few-Shot Local Voice Profile Cloner via SpeakerKit

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Generates custom local neural TTS voice profiles from reference audio recordings without cloud APIs, binding voice acoustic profiles to active agent personas.

## Architecture (planned; none of these files exist)
- **Layer**: a shared live-voice configuration module that accepts a custom `voiceProfile` parameter in `LiveVoiceConfig`.
- **Service**: a voice service in `packages/services` that sets the active voice profile dynamically.
- **UI**: Voice settings panel with profile selection and instant audio preview.
- **Specification**: See [specs/live-voice-mode.md](live-voice-mode.md).

## Route investigation (2026-10-13, ledger row 1271)

The only neural synthesis runtime Orvlet links is TTSKit 1.1.0 (`argmax-oss-swift`, pinned with
`exact:`) running the Qwen3-TTS **CustomVoice** Core ML components. That runtime has no
reference-audio, speaker-embedding or in-context prompt input; upstream `v1.1.1` and the
`argmaxinc/ttskit-coreml` repository at the pinned commit likewise carry only CustomVoice variants.
SpeakerKit diarization embeddings are not a cloning route. Until a licence-compatible
reference-conditioned synthesis runtime exists locally (a TTSKit Base/clone variant, or an MLX Swift
port of such a model), the consent capture, profile store, reference-conditioned playback and
offline/cancel/quality gates cannot be built honestly. Evidence:
`docs/parity-workstreams/receipts/missing-easiest-first-20261009/row1271/README.md`.

## Route (2026-10-20)

A licence-compatible reference-conditioned route now exists outside TTSKit: Qwen3-TTS 12Hz **Base**
(Apache-2.0, `mlx-community/Qwen3-TTS-12Hz-0.6B-Base-bf16` or 1.7B-Base), whose `generate` takes a
reference waveform and its transcript, run by `mlx-audio` in the user's local Python. Consent
capture, the profile store, reference-conditioned synthesis and deletion are implemented by
`orvlet speech profile …` and `orvlet speech say --route qwen3-tts-clone` (specs/local-speech-routes.md).
The engine's TTSKit route is unchanged and still has no reference input; the desktop Settings → Voice
profile UI is not built.

## Required behaviour once a route exists

- Reference audio comes from a file or a recorded clip the user explicitly consents to, with the
  consent and source recorded with the profile; no live capture starts without a user action.
- Profiles are stored only under Orvlet's data root, deletable, and never uploaded.
- Synthesis stays on the Engine's single speech-job line; cancellation drops the audio.
- Preview plays real model output; nothing is simulated.

## Verification
- Documentation consistency: `tests/row1271-voice-cloner-docs.test.mjs` (the row receipt's statement of
  what the engine links matches `packages/desktop/native/orvlet-engine/Package.swift`, and this section
  names only files that exist).
- Behaviour: `apps/orvlet-cli/packages/cli/test/speech-command.row1271.test.ts` (consent, profile
  store, refusals before any process, deletion; real-model synthesis, pitch following the reference
  and an offline run when `ORVLET_AUDIO_PYTHON` and `ORVLET_SPEECH_MODELS` are set). Spec:
  `specs/local-speech-routes.md`.
- Architecture governance: `pnpm architecture:check`.
