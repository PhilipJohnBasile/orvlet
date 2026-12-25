// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.

import type { ValidatedLanguageHint } from "./qwenForcedAlignerFormats.js";

export type OmniVoiceMode = "default" | "voice-design" | "voice-profile" | "designed-voice";

export interface OmniVoiceRunnerRequest {
  readonly modelDir: string;
  readonly text: string;
  readonly language?: string;
  readonly voiceMode: OmniVoiceMode;
  readonly voiceDescription?: string;
  readonly referenceAudioPath?: string;
  readonly referenceSha256?: string;
  readonly referenceTranscript?: string;
  readonly seed: number;
  readonly temperature: number;
  readonly numSteps: number;
  readonly deterministic: boolean;
  readonly offlineEnv: NodeJS.ProcessEnv;
}

export interface OmniVoiceRunnerOutput {
  readonly wavBytes: Uint8Array;
  readonly loadSeconds?: number;
  readonly elapsedSeconds?: number;
}

export interface OmniVoiceRunner {
  synthesize(input: OmniVoiceRunnerRequest, signal?: AbortSignal): Promise<OmniVoiceRunnerOutput>;
}

export interface QwenForcedAlignerRunnerInput {
  readonly modelDir: string;
  readonly audio: Uint8Array;
  readonly transcript: string;
  readonly words: readonly string[];
  readonly languageHint?: ValidatedLanguageHint;
  readonly offlineEnv: NodeJS.ProcessEnv;
}

export interface QwenForcedAlignerRunnerOutput {
  readonly durationSeconds: number;
  readonly detectedLanguage: string;
  readonly words: readonly { readonly text: string; readonly startSeconds: number | null; readonly endSeconds: number | null; readonly confidence?: number }[];
  readonly extraRecognizedWords?: readonly string[];
}

export interface QwenForcedAlignerRunner {
  align(input: QwenForcedAlignerRunnerInput, signal?: AbortSignal): Promise<QwenForcedAlignerRunnerOutput>;
}
