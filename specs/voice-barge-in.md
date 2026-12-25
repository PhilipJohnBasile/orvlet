# Real-Time Voice Interruption Barge-In

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Immediate audio processing cutoff and speech synthesis halt when user microphone audio crosses speech detection energy thresholds during agent playback.

## Architecture
- **Layer**: `packages/shared/src/voice/liveVoiceMode.ts` defines voice session states (`idle`, `listening`, `processing`, `speaking`, `interrupted`).
- **Service**: `packages/services/src/voice/liveVoiceModeService.ts` implements `pushAudioFrame` and `handleUserBargeIn`.
- **UI**: Voice overlay with instant state transition to interrupted and listening.
- **Specification**: See [specs/live-voice-mode.md](live-voice-mode.md).

## Verification
- Automated test suite: `tests/live-voice-mode.test.ts`.
- Architecture governance: `pnpm architecture:check`.
