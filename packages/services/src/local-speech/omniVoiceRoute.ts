// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// OmniVoice (k2-fsa/OmniVoice) 600+ language Diffusion-LM TTS route (row #3275,
// specs/omni-speech-and-streaming-asr.md). Local discovery, #1271 consented voice-profile
// enforcement, deterministic invocation telemetry, and honest missing-dependency refusal.

import type { OmniVoiceMode, OmniVoiceRunner, OmniVoiceRunnerOutput } from "./omniSpeechRunnerTypes.js";
export type { OmniVoiceMode, OmniVoiceRunner, OmniVoiceRunnerOutput, OmniVoiceRunnerRequest } from "./omniSpeechRunnerTypes.js";
import { buildOfflineSpeechWorkerEnv, createOmniSpeechRunner, MissingSpeechDependency } from "./omniSpeechWorker.js";
import { frameCount, parseWav } from "@orvlet/shared/audio-edit";
import {
  sha256Hex,
  verifyConsentedVoiceProfile,
  verifyDesignedVoiceForOmniVoice,
  type VerifiedDesignedVoice,
  type VerifiedVoiceProfile,
} from "./omniVoiceConsent.js";
import {
  OMNI_VOICE_ROUTE_ID,
  OMNI_VOICE_SPEC,
  detectOmniVoiceConfigJson,
  discoverOmniVoiceCheckpoint,
  type DiscoveredOmniVoiceCheckpoint,
  type OmniVoiceDiscoveryConfig,
  type OmniVoiceModelSpec,
} from "./omniVoiceDiscovery.js";

export {
  OMNI_VOICE_ROUTE_ID,
  OMNI_VOICE_SPEC,
  detectOmniVoiceConfigJson,
  discoverOmniVoiceCheckpoint,
  verifyConsentedVoiceProfile,
  verifyDesignedVoiceForOmniVoice,
  type DiscoveredOmniVoiceCheckpoint,
  type OmniVoiceDiscoveryConfig,
  type OmniVoiceModelSpec,
  type VerifiedDesignedVoice,
  type VerifiedVoiceProfile,
};

const MAX_SPOKEN_CHARS = 2_000;
const MAX_DESCRIPTION_CHARS = 500;
const BCP47_RE = /^[a-zA-Z]{2,3}(?:-[a-zA-Z]{4})?(?:-(?:[a-zA-Z]{2}|\d{3}))?(?:-[a-zA-Z0-9]{5,8})*$/u;


export interface OmniVoiceSynthesisRequest {
  readonly text: string;
  readonly language?: string | undefined;
  readonly voiceMode?: OmniVoiceMode | undefined;
  readonly voiceDescription?: string | undefined;
  readonly profileId?: string | undefined;
  readonly designedVoiceId?: string | undefined;
  /** Always rejected: reference audio must come from a verified #1271 profile or #1636 designed voice. */
  readonly rawReferencePath?: string | undefined;
  readonly seed?: number | undefined;
  readonly temperature?: number | undefined;
  readonly numSteps?: number | undefined;
  readonly deterministic?: boolean | undefined;
}

export type OmniVoiceErrorCode =
  | "model-missing"
  | "missing-dependency"
  | "profile-missing"
  | "consent-missing"
  | "reference-changed"
  | "voice-missing"
  | "invalid-input"
  | "cancelled"
  | "synthesis-failed";

export type OmniVoiceSynthesisResult =
  | {
      readonly ok: true;
      readonly route: typeof OMNI_VOICE_ROUTE_ID;
      readonly modelDir: string;
      readonly audio: Uint8Array;
      readonly wavSha256: string;
      readonly sampleRate: number;
      readonly audioDurationSeconds: number;
      readonly loadSeconds: number;
      readonly elapsedSeconds: number;
      readonly wallTimeSeconds: number;
      readonly realTimeFactor: number;
      readonly deterministic: boolean;
      readonly seed: number;
      readonly temperature: number;
      readonly numSteps: number;
      readonly voiceMode: OmniVoiceMode;
      readonly language?: string;
      readonly profileId?: string;
      readonly designedVoiceId?: string;
      readonly referenceSha256?: string;
      readonly consentRecord?: VerifiedVoiceProfile["consent"];
      readonly fallbackUsed: false;
    }
  | { readonly ok: false; readonly code: OmniVoiceErrorCode; readonly message: string; readonly missingDependencies?: readonly string[]; readonly fallbackUsed: false };

/** Deterministic OmniVoice invocation with #1271 consent guardrails, RTF + SHA-256 telemetry, and honest refusals. */
export async function invokeOmniVoiceSynthesis(options: {
  readonly discovery: OmniVoiceDiscoveryConfig;
  readonly dataRoot: string;
  readonly request: OmniVoiceSynthesisRequest;
  readonly runner?: OmniVoiceRunner | null;
  readonly env?: NodeJS.ProcessEnv;
  readonly signal?: AbortSignal;
  readonly nowMs?: () => number;
}): Promise<OmniVoiceSynthesisResult> {
  if (options.signal?.aborted) return { ok: false, code: "cancelled", message: "OmniVoice synthesis was cancelled.", fallbackUsed: false };
  const { request } = options;
  const text = request.text.trim();
  if (!text || text.length > MAX_SPOKEN_CHARS) {
    return { ok: false, code: "invalid-input", message: `OmniVoice text must be 1–${MAX_SPOKEN_CHARS} characters.`, fallbackUsed: false };
  }
  if (request.rawReferencePath !== undefined) {
    return { ok: false, code: "consent-missing", message: "consent-missing: raw reference audio paths are refused; create a consented #1271 voice profile first.", fallbackUsed: false };
  }
  if (request.profileId && request.designedVoiceId) {
    return { ok: false, code: "invalid-input", message: "Specify either profileId or designedVoiceId, not both.", fallbackUsed: false };
  }
  const language = request.language?.trim();
  if (language && !BCP47_RE.test(language)) {
    return { ok: false, code: "invalid-input", message: `Invalid OmniVoice language hint "${language}".`, fallbackUsed: false };
  }

  const voiceMode: OmniVoiceMode = request.voiceMode ?? (request.profileId ? "voice-profile" : request.designedVoiceId ? "designed-voice" : request.voiceDescription ? "voice-design" : "default");
  let verifiedProfile: VerifiedVoiceProfile | undefined;
  let verifiedDesigned: VerifiedDesignedVoice | undefined;
  let cleanedDescription: string | undefined;

  if (voiceMode === "voice-profile") {
    if (!request.profileId) return { ok: false, code: "consent-missing", message: "consent-missing: voice-profile mode requires a consented profileId.", fallbackUsed: false };
    const verified = await verifyConsentedVoiceProfile(options.dataRoot, request.profileId);
    if (!verified.ok) return { ...verified, fallbackUsed: false };
    verifiedProfile = verified.profile;
  } else if (voiceMode === "designed-voice") {
    if (!request.designedVoiceId) return { ok: false, code: "voice-missing", message: "designed-voice mode requires a designedVoiceId.", fallbackUsed: false };
    const verified = await verifyDesignedVoiceForOmniVoice(options.dataRoot, request.designedVoiceId);
    if (!verified.ok) return { ...verified, fallbackUsed: false };
    verifiedDesigned = verified.voice;
  } else if (voiceMode === "voice-design") {
    const desc = (request.voiceDescription ?? "").replace(/\s+/gu, " ").trim();
    if (!desc || [...desc].length > MAX_DESCRIPTION_CHARS || /\p{Cc}/u.test(desc)) {
      return { ok: false, code: "invalid-input", message: `voiceDescription must be plain text of 1–${MAX_DESCRIPTION_CHARS} characters.`, fallbackUsed: false };
    }
    cleanedDescription = desc;
  }

  const { checkpoint } = await discoverOmniVoiceCheckpoint(options.discovery, options.dataRoot, options.env ?? process.env);
  if (!checkpoint.installed || !checkpoint.modelDir) {
    return { ok: false, code: "model-missing", message: "model-missing: place k2-fsa/OmniVoice locally (no system-voice fallback is performed).", fallbackUsed: false };
  }
  const runner = options.runner === undefined ? createOmniSpeechRunner(options.dataRoot) : options.runner;
  if (!runner) {
    return {
      ok: false,
      code: "missing-dependency",
      message: "missing-dependency: OmniVoice local runtime is not configured (Orvlet never fakes audio or falls back to macOS say).",
      missingDependencies: ["local OmniVoice inference runtime (omnivoice Python/MLX helper)"],
      fallbackUsed: false,
    };
  }

  const deterministic = request.deterministic ?? request.temperature === 0;
  const seed = request.seed ?? 0;
  const temperature = request.temperature ?? (deterministic ? 0 : 0.7);
  const numSteps = request.numSteps ?? 32;
  const nowMs = options.nowMs ?? (() => performance.now());
  const startedMs = nowMs();
  let output: OmniVoiceRunnerOutput;
  try {
    output = await runner.synthesize(
      {
        modelDir: checkpoint.modelDir,
        text,
        ...(language ? { language } : {}),
        voiceMode,
        ...(cleanedDescription ? { voiceDescription: cleanedDescription } : {}),
        ...(verifiedProfile ? { referenceAudioPath: verifiedProfile.referencePath, referenceSha256: verifiedProfile.referenceSha256, referenceTranscript: verifiedProfile.transcript } : {}),
        ...(verifiedDesigned ? { referenceAudioPath: verifiedDesigned.referencePath, referenceSha256: verifiedDesigned.referenceSha256, referenceTranscript: verifiedDesigned.transcript } : {}),
        seed,
        temperature,
        numSteps,
        deterministic,
        offlineEnv: buildOfflineSpeechWorkerEnv(options.env ?? process.env),
      },
      options.signal,
    );
  } catch (error) {
    if (error instanceof MissingSpeechDependency) return { ok: false, code: "missing-dependency", message: error.message, missingDependencies: [error.message], fallbackUsed: false };
    return options.signal?.aborted
      ? { ok: false, code: "cancelled", message: "OmniVoice synthesis was cancelled.", fallbackUsed: false }
      : { ok: false, code: "synthesis-failed", message: error instanceof Error ? error.message : String(error), fallbackUsed: false };
  }

  let parsedWav: ReturnType<typeof parseWav>;
  try {
    parsedWav = parseWav(output.wavBytes);
  } catch (error) {
    return { ok: false, code: "synthesis-failed", message: `OmniVoice runner returned invalid WAV audio: ${error instanceof Error ? error.message : String(error)}`, fallbackUsed: false };
  }
  const audioDurationSeconds = frameCount(parsedWav) / parsedWav.sampleRate;
  if (!Number.isFinite(audioDurationSeconds) || audioDurationSeconds <= 0) {
    return { ok: false, code: "synthesis-failed", message: "OmniVoice runner returned empty WAV audio.", fallbackUsed: false };
  }
  const wallTimeSeconds = Math.max(0, (nowMs() - startedMs) / 1000);
  const loadSeconds = Math.max(0, output.loadSeconds ?? 0);
  const elapsedSeconds = Math.max(0, output.elapsedSeconds ?? Math.max(0, wallTimeSeconds - loadSeconds));
  return {
    ok: true,
    route: OMNI_VOICE_ROUTE_ID,
    modelDir: checkpoint.modelDir,
    audio: output.wavBytes,
    wavSha256: sha256Hex(output.wavBytes),
    sampleRate: parsedWav.sampleRate,
    audioDurationSeconds: Number(audioDurationSeconds.toFixed(4)),
    loadSeconds: Number(loadSeconds.toFixed(4)),
    elapsedSeconds: Number(elapsedSeconds.toFixed(4)),
    wallTimeSeconds: Number(wallTimeSeconds.toFixed(4)),
    realTimeFactor: Number((elapsedSeconds / audioDurationSeconds).toFixed(4)),
    deterministic,
    seed,
    temperature,
    numSteps,
    voiceMode,
    ...(language ? { language } : {}),
    ...(verifiedProfile ? { profileId: verifiedProfile.id, referenceSha256: verifiedProfile.referenceSha256, consentRecord: verifiedProfile.consent } : {}),
    ...(verifiedDesigned ? { designedVoiceId: verifiedDesigned.id, referenceSha256: verifiedDesigned.referenceSha256 } : {}),
    fallbackUsed: false,
  };
}
