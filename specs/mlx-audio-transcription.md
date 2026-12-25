# MLX Audio: Timestamped and Speaker-Labeled Transcription Results

> **Status: planned, not implemented.** A work-in-progress simulation of this feature was removed on
> 2026-09-29 because it returned invented results. Any file, service, dialog or command palette entry
> this document names as existing does not exist. The text below is the design to build against.

Speech-to-text models like Whisper, Qwen3-ASR, and MLX-Audio produce time-aligned transcripts and speaker boundary markers. This specification formalizes timestamped word/segment alignment, speaker diarization labeling, and standard subtitle export (`SRT`, `WebVTT`, `JSON`, `TSV`).

## Principles

1. **Word-Level and Segment-Level Alignment**:
   - Each transcript segment retains precise `startSec` and `endSec` boundaries.
   - Individual words contain granular confidence scores and timing metrics.
2. **Speaker Diarization & Labeling**:
   - Audio segments are attributed to speaker IDs (e.g. `speaker_1`, `speaker_2`).
   - Allows renaming speaker identities (e.g. `Alice`, `Bob`) uniformly across the transcript.
3. **Structured Export**:
   - Produces standard SubRip (`.srt`) and WebVTT (`.vtt`) formats with correct millisecond timecodes.
   - Outputs machine-readable JSON and TSV data streams for agent consumption.

## Data Structures

```typescript
export interface AudioTranscriptionWord {
  word: string;
  startSec: number;
  endSec: number;
  confidence: number;
  speakerLabel?: string;
}

export interface AudioTranscriptionSegment {
  id: number;
  startSec: number;
  endSec: number;
  text: string;
  speakerLabel: string;
  words: AudioTranscriptionWord[];
  avgConfidence: number;
}

export interface SpeakerDiarizationResult {
  speakerId: string;
  displayName: string;
  totalSpeechDurationSec: number;
  segmentCount: number;
}

export interface TimestampedTranscriptionResult {
  text: string;
  durationSec: number;
  language: string;
  modelId: string;
  segments: AudioTranscriptionSegment[];
  speakers: SpeakerDiarizationResult[];
  timestampAccuracy: "word" | "segment";
}
```
