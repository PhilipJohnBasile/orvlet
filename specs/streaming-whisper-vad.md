# Real-Time Streaming Whisper Voice Activity Detection

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Low-latency voice activity detection (VAD) coupled with streaming Whisper speech-to-text transcription, providing real-time audio chunk segmentation and energy thresholding.

## Architecture
- **Layer**: `packages/shared/src/models/mlxAudioTranscription.ts` defines timestamped segments, word alignments, and diarization.
- **Service**: `packages/services/src/models/mlxAudioTranscriptionService.ts` and `LiveVoiceModeService` process audio frames and VAD gating.
- **UI**: Live voice indicator with speaking/listening visualizer and subtitle overlay.
- **Specification**: See [specs/mlx-audio-transcription.md](mlx-audio-transcription.md) and [specs/live-voice-mode.md](live-voice-mode.md).

## Verification
- Automated test suite: `tests/mlx-audio-transcription.test.ts`.
- Architecture governance: `pnpm architecture:check`.
