# Streaming VAD Energy Gating for Silence Suppression

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

## Overview
Voice Activity Detection (VAD) energy gating that calculates root-mean-square (RMS) audio energy and suspends transcription during background silence to minimize CPU and power consumption.

## Architecture
- **Layer**: `packages/shared/src/liveVoiceMode.ts` defines `VoiceVADResult` and threshold parameters.
- **Service**: `packages/services/src/voice/liveVoiceModeService.ts` evaluates audio frames and calculates RMS energy levels against thresholds.
- **UI**: Visual audio meter reflecting live RMS audio levels and active speech states.
- **Specification**: See [specs/live-voice-mode.md](live-voice-mode.md).

## Verification
- Automated test suite: `tests/live-voice-mode.test.ts`.
- Architecture governance: `pnpm architecture:check`.
