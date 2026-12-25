# Real-Time Streaming WhisperKit Transcriber with VAD & Word Timestamps

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
High-performance speech-to-text dictation with CoreML/ANE acceleration and millisecond word-level timestamps and speaker diarization.

## Architecture
- **Layer**: `packages/shared/src/models/mlxAudioTranscription.ts` defines word timings, speaker labels, and SRT/VTT formatters.
- **Service**: `packages/services/src/models/mlxAudioTranscriptionService.ts` executes word alignment and transcription export.
- **UI**: Live subtitle viewer and audio transcription manager.
- **Specification**: See [specs/mlx-audio-transcription.md](mlx-audio-transcription.md).

## Verification
- Automated test suite: `tests/mlx-audio-transcription.test.ts`.
- Architecture governance: `pnpm architecture:check`.
