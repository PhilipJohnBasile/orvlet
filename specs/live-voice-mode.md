# Live Voice Mode

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.
>
> **2026-10-20:** the local loop this design describes (listen, reply with streamed speech, barge-in,
> background jobs with spoken progress, a visible capture and model route) is built on voice
> conversation mode instead of a separate `ILiveVoiceModeService`: see specs/voice-conversation.md
> ("Background jobs", "Route line") and `tests/voice-local-loop.row1491.test.tsx`. The interface
> below was not built.

## Problem Statement
Interactive pair programming and task brainstorming benefit significantly from low-latency, full-duplex conversational voice mode. Orvlet requires a live voice mode controller that coordinates audio capture, voice activity detection (VAD), streaming transcription, model response generation, real-time speech synthesis (TTS), and user barge-in / interrupt handling without blocking ongoing desktop workbench operations.

## Architecture & Data Flow
1. **Audio Session Lifecycle**:
   - `LiveVoiceConfig`: Configures sample rate, VAD sensitivity threshold, silence timeout (ms), and active TTS voice profile.
   - States: `idle`, `listening`, `processing`, `speaking`, `interrupted`.
2. **Full-Duplex VAD & Barge-in**:
   - Continuously monitors incoming microphone audio buffers.
   - Triggers barge-in cancellation when user speech is detected while the agent is currently speaking, pausing playback and resetting synthesis buffers.
3. **Turn Sequencing**:
   - Dispatches transcribed user utterance as an interactive turn.
   - Streams speech synthesis audio chunks concurrently as response tokens are generated.

## Interface
- `ILiveVoiceModeService`:
  - `startSession(config?: Partial<LiveVoiceConfig>): Promise<LiveVoiceSessionState>`
  - `stopSession(): Promise<void>`
  - `pushAudioFrame(pcmData: Uint8Array): VoiceVADResult`
  - `handleUserBargeIn(): void`
  - `getSessionState(): LiveVoiceSessionState`
  - `subscribe(listener: (state: LiveVoiceSessionState) => void): () => void`

## Live spectrum (row 2680)

Read-aloud with an Orvlet Engine voice renders and plays chunk by chunk (the first chunk plays while later ones render). While a chunk plays, `createAudioElementPlayer` taps its `<audio>` element with an `AnalyserNode` (`packages/ui/src/lib/audioSpectrum.ts`) and the read-aloud button shows 16 live bars (`LiveSpectrum`). While dictation holds the microphone, the microphone pill taps a read-only microphone stream the same way. Taps stop when playback ends, is stopped, or dictation ends; the microphone tap is never routed to the speakers.

Executed (row 2680, 2026-11-02): `tests/fixtures/read-aloud-spectrum-real-app.row2680.mjs` with a
real Kokoro voice on the source app. Two chunks; the first played 122 ms after it was ready and 31 s
before the last chunk existed; 269 of 312 spectrum samples had at least two bars above 12% (peak 94%),
and the spectrum disappeared when playback stopped. Receipt:
`docs/parity-workstreams/receipts/w68-20261030/2680/`.

