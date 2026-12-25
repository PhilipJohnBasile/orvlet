# SpeakerKit Local Voiceprint Diarization & Identity Labeling

> **Status: superseded.** The Orvlet Engine implements local diarization and voiceprint identity
> suggestions as specified in [speakerkit-voiceprint-diarization-v153-row-1190.md](speakerkit-voiceprint-diarization-v153-row-1190.md).
> The renderer files this legacy text names below do not exist. A work-in-progress simulation was removed
> on 2026-09-29 because it returned invented results.

## Overview
Identify distinct speakers in audio streams locally using acoustic voiceprints and segment boundary detection without external APIs. Allows renaming and relabeling speaker identities across full transcripts.

## Architecture
- **Layer**: `packages/shared/src/models/mlxAudioTranscription.ts` defines `SpeakerDiarizationResult` and segment alignment.
- **Service**: `packages/services/src/audio/mlxAudioTranscriptionService.ts` implements `aggregateSpeakerDiarization` and `relabelSpeaker`.
- **UI**: `packages/ui/src/audio/MlxAudioTranscriptionDialog.tsx` renders speaker chips and allows inline identity renaming.
- **Specification**: See [specs/mlx-audio-transcription.md](mlx-audio-transcription.md).

## Verification
- Automated test suite: `tests/mlx-audio-transcription.test.ts`.
- Architecture governance: `pnpm architecture:check`.
