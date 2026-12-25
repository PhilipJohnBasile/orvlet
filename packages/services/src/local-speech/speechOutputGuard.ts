// Output guards for local speech (specs/local-speech-output-guards-row-2024.md). Pure measurement
// and decision code: decode the model's WAV, measure silence / duration / pitch, parse bracketed
// delivery controls, and answer accept / stop / redraw with a reason. No model or network work.
import type {
  SpeechGuardDecision,
  SpeechGuardReason,
  SpeechOutputGuardReport,
  SpeechGuardAttemptReport,
} from "@orvlet/shared";
import { SPEECH_OUTPUT_GUARD_DEFAULTS } from "@orvlet/shared";

export interface SpeechOutputGuardSettings {
  silenceDbfs: number;
  silenceMs: number;
  shortReplyRatio: number;
  pitchJumpSemitones: number;
  maxRedraws: number;
  redrawBudgetMs: number;
  allowedControls: string[];
}

export interface DecodedSpeechWav {
  sampleRate: number;
  channels: number;
  samples: Float32Array;
}

export interface SpeechAudioAnalysis {
  durationSeconds: number;
  voicedSeconds: number;
  rmsDbfs: number;
  trailingSilenceSeconds: number;
  longestSilenceSeconds: number;
  medianPitchHz: number | null;
  startPitchHz: number | null;
  endPitchHz: number | null;
  pitchJumpSemitones: number;
}

export interface DeliveryControlResult {
  spokenText: string;
  droppedControls: string[];
  allowedControls: string[];
}

const FRAME_SECONDS = 0.02;
const PITCH_FRAME_SECONDS = 0.04;
const PITCH_HOP_SECONDS = 0.02;
const MIN_PITCH_HZ = 70;
const MAX_PITCH_HZ = 500;
const MIN_VOICING_STRENGTH = 0.45;
const RMS_FLOOR = 1e-8;

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/** Stored settings are already validated; this keeps direct callers inside the documented ranges. */
export function resolveSpeechOutputGuardSettings(input: Partial<SpeechOutputGuardSettings> = {}): SpeechOutputGuardSettings {
  const defaults = SPEECH_OUTPUT_GUARD_DEFAULTS;
  return {
    silenceDbfs: clamp(input.silenceDbfs ?? defaults.silenceDbfs, -90, -6),
    silenceMs: clamp(Math.round(input.silenceMs ?? defaults.silenceMs), 50, 5_000),
    shortReplyRatio: clamp(input.shortReplyRatio ?? defaults.shortReplyRatio, 0.1, 1),
    pitchJumpSemitones: clamp(input.pitchJumpSemitones ?? defaults.pitchJumpSemitones, 1, 24),
    maxRedraws: clamp(Math.round(input.maxRedraws ?? defaults.maxRedraws), 0, 5),
    redrawBudgetMs: clamp(Math.round(input.redrawBudgetMs ?? defaults.redrawBudgetMs), 500, 60_000),
    allowedControls: [...new Set((input.allowedControls ?? defaults.allowedControls).map((control) => control.trim().toLowerCase()).filter(Boolean))],
  };
}

/** Decode a RIFF/WAVE 16-bit PCM (or extensible PCM) file to mono float samples. */
export function decodeSpeechWav(bytes: Uint8Array): DecodedSpeechWav {
  if (bytes.byteLength < 44) throw new Error("wav-format: the file is too short.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const tag = (offset: number) => String.fromCharCode(bytes[offset]!, bytes[offset + 1]!, bytes[offset + 2]!, bytes[offset + 3]!);
  if (tag(0) !== "RIFF" || tag(8) !== "WAVE") throw new Error("wav-format: not a RIFF/WAVE file.");
  let format: { channels: number; sampleRate: number; bits: number } | null = null;
  let data: { offset: number; size: number } | null = null;
  let offset = 12;
  while (offset + 8 <= bytes.byteLength) {
    const id = tag(offset);
    const size = view.getUint32(offset + 4, true);
    const body = offset + 8;
    if (id === "fmt " && size >= 16 && body + 16 <= bytes.byteLength) {
      const code = view.getUint16(body, true);
      if (code !== 1 && code !== 0xfffe) throw new Error(`wav-format: unsupported audio format ${code}.`);
      format = { channels: view.getUint16(body + 2, true), sampleRate: view.getUint32(body + 4, true), bits: view.getUint16(body + 14, true) };
    } else if (id === "data") {
      data = { offset: body, size: Math.min(size, bytes.byteLength - body) };
    }
    offset = body + size + (size % 2);
  }
  if (!format || !data) throw new Error("wav-format: the file has no fmt or data chunk.");
  if (format.bits !== 16) throw new Error(`wav-format: expected 16-bit PCM, found ${format.bits}-bit.`);
  if (format.channels < 1 || format.channels > 2) throw new Error(`wav-format: expected one or two channels, found ${format.channels}.`);
  if (!Number.isFinite(format.sampleRate) || format.sampleRate < 8_000 || format.sampleRate > 192_000) {
    throw new Error(`wav-format: unsupported sample rate ${format.sampleRate}.`);
  }
  const frames = Math.floor(data.size / (2 * format.channels));
  const samples = new Float32Array(frames);
  for (let frame = 0; frame < frames; frame += 1) {
    let sum = 0;
    for (let channel = 0; channel < format.channels; channel += 1) {
      sum += view.getInt16(data.offset + (frame * format.channels + channel) * 2, true) / 32_768;
    }
    samples[frame] = sum / format.channels;
  }
  return { sampleRate: format.sampleRate, channels: format.channels, samples };
}

function dbfs(rms: number): number {
  return Math.max(-120, 20 * Math.log10(Math.max(rms, RMS_FLOOR)));
}

function frameRms(samples: Float32Array, start: number, length: number): number {
  if (length <= 0) return 0;
  let square = 0;
  for (let index = start; index < start + length && index < samples.length; index += 1) square += samples[index]! * samples[index]!;
  return Math.sqrt(square / length);
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((left, right) => left - right);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[middle - 1]! + sorted[middle]!) / 2 : sorted[middle]!;
}

/** Normalized autocorrelation pitch for one Hann-windowed frame; null when the frame is unvoiced. */
function framePitchHz(samples: Float32Array, start: number, length: number, sampleRate: number): number | null {
  if (length < 2) return null;
  const window = new Float32Array(length);
  let mean = 0;
  for (let index = 0; index < length; index += 1) mean += samples[start + index]!;
  mean /= length;
  let energy = 0;
  for (let index = 0; index < length; index += 1) {
    const hann = 0.5 - 0.5 * Math.cos((2 * Math.PI * index) / (length - 1));
    window[index] = (samples[start + index]! - mean) * hann;
    energy += window[index]! * window[index]!;
  }
  if (energy <= 0) return null;
  const minLag = Math.max(1, Math.floor(sampleRate / MAX_PITCH_HZ));
  const maxLag = Math.min(length - 2, Math.ceil(sampleRate / MIN_PITCH_HZ));
  if (maxLag <= minLag) return null;
  const correlations = new Float32Array(maxLag + 2);
  let bestLag = 0;
  let best = 0;
  for (let lag = minLag; lag <= maxLag; lag += 1) {
    let sum = 0;
    for (let index = 0; index < length - lag; index += 1) sum += window[index]! * window[index + lag]!;
    const correlation = sum / energy;
    correlations[lag] = correlation;
    if (correlation > best) {
      best = correlation;
      bestLag = lag;
    }
  }
  if (best < MIN_VOICING_STRENGTH || bestLag === 0) return null;
  const previous = correlations[bestLag - 1] ?? best;
  const next = correlations[bestLag + 1] ?? best;
  const denominator = previous - 2 * best + next;
  const shift = denominator === 0 ? 0 : (0.5 * (previous - next)) / denominator;
  return sampleRate / (bestLag + shift);
}

function pitchJumpSemitones(first: number | null, last: number | null): number {
  if (first === null || last === null || first <= 0 || last <= 0) return 0;
  return Math.abs(12 * Math.log2(last / first));
}

/**
 * Measure one take. `referencePitchHz` is the previous accepted take's median for the same voice
 * (optional); the larger of the within-take and reference register jump is reported.
 */
export function analyzeSpeechWav(
  wav: DecodedSpeechWav,
  settings: Pick<SpeechOutputGuardSettings, "silenceDbfs">,
  referencePitchHz?: number | null,
): SpeechAudioAnalysis {
  const { sampleRate, samples } = wav;
  const durationSeconds = samples.length / sampleRate;
  if (durationSeconds <= 0) {
    return {
      durationSeconds: 0,
      voicedSeconds: 0,
      rmsDbfs: -120,
      trailingSilenceSeconds: 0,
      longestSilenceSeconds: 0,
      medianPitchHz: null,
      startPitchHz: null,
      endPitchHz: null,
      pitchJumpSemitones: 0,
    };
  }
  const frameLength = Math.max(1, Math.round(sampleRate * FRAME_SECONDS));
  const frameCount = Math.ceil(samples.length / frameLength);
  const frameDb: number[] = [];
  let silentRun = 0;
  let longestSilentRun = 0;
  let voicedFrames = 0;
  let totalSquare = 0;
  for (let index = 0; index < samples.length; index += 1) totalSquare += samples[index]! * samples[index]!;
  const voicedThreshold = Math.min(-1, settings.silenceDbfs + 6);
  for (let frame = 0; frame < frameCount; frame += 1) {
    const start = frame * frameLength;
    const length = Math.min(frameLength, samples.length - start);
    const db = dbfs(frameRms(samples, start, length));
    frameDb.push(db);
    if (db > voicedThreshold) {
      voicedFrames += 1;
      silentRun = 0;
    } else {
      silentRun += 1;
      longestSilentRun = Math.max(longestSilentRun, silentRun);
    }
  }
  // The run at the end is the trailing silence, not necessarily the longest one.
  let trailingFrames = 0;
  for (let frame = frameDb.length - 1; frame >= 0 && frameDb[frame]! <= voicedThreshold; frame -= 1) trailingFrames += 1;
  const frameSeconds = frameLength / sampleRate;

  const pitchFrameLength = Math.max(2, Math.round(sampleRate * PITCH_FRAME_SECONDS));
  const pitchHop = Math.max(1, Math.round(sampleRate * PITCH_HOP_SECONDS));
  const pitches: number[] = [];
  for (let start = 0; start + pitchFrameLength <= samples.length; start += pitchHop) {
    if (dbfs(frameRms(samples, start, pitchFrameLength)) <= voicedThreshold) continue;
    const pitch = framePitchHz(samples, start, pitchFrameLength, sampleRate);
    if (pitch !== null) pitches.push(pitch);
  }
  const groupSize = Math.max(1, Math.floor(pitches.length / 3));
  const startPitchHz = pitches.length >= 3 ? median(pitches.slice(0, groupSize)) : null;
  const endPitchHz = pitches.length >= 3 ? median(pitches.slice(-groupSize)) : null;
  const medianPitchHz = median(pitches);
  const withinTake = pitchJumpSemitones(startPitchHz, endPitchHz);
  const againstReference =
    medianPitchHz !== null && referencePitchHz !== undefined && referencePitchHz !== null && referencePitchHz > 0
      ? pitchJumpSemitones(medianPitchHz, referencePitchHz)
      : 0;
  return {
    durationSeconds,
    voicedSeconds: Math.min(durationSeconds, voicedFrames * frameSeconds),
    rmsDbfs: dbfs(Math.sqrt(totalSquare / samples.length)),
    trailingSilenceSeconds: Math.min(durationSeconds, trailingFrames * frameSeconds),
    longestSilenceSeconds: Math.min(durationSeconds, longestSilentRun * frameSeconds),
    medianPitchHz,
    startPitchHz,
    endPitchHz,
    pitchJumpSemitones: Math.max(withinTake, againstReference),
  };
}

/** A deterministic reading-rate expectation for one reply (specs/local-speech-output-guards-row-2024.md). */
export function expectedSpeechSeconds(text: string): number {
  // Bracketed delivery controls are instructions, not words, even when they stay in the model text.
  const plain = text.replace(/\[[A-Za-z][A-Za-z0-9 _-]{0,31}\]/gu, " ");
  const words = plain.match(/[\p{L}\p{N}]+(?:['’][\p{L}\p{N}]+)*/gu)?.length ?? 0;
  const sentenceEnds = plain.match(/[.!?]+/gu)?.length ?? 0;
  const commas = plain.match(/[,;:]+/gu)?.length ?? 0;
  return Math.max(0.4, words / 2.6 + sentenceEnds * 0.22 + commas * 0.12);
}

const DELIVERY_CONTROL = /\[([A-Za-z][A-Za-z0-9 _-]{0,31})\]/gu;

/**
 * Keep allowlisted bracketed controls in the text and remove every other one. Returns the text the
 * model receives plus both lists for the report; non-control brackets are left alone.
 */
export function applyDeliveryControls(text: string, allowedControls: string[]): DeliveryControlResult {
  const allowed = new Set(allowedControls.map((control) => control.trim().toLowerCase()).filter(Boolean));
  const kept: string[] = [];
  const dropped = new Set<string>();
  const spoken = text.replace(DELIVERY_CONTROL, (_match, raw: string) => {
    const control = raw.trim().replace(/\s+/gu, " ").toLowerCase();
    if (allowed.has(control)) {
      kept.push(control);
      return `[${control}]`;
    }
    dropped.add(control);
    return " ";
  });
  return {
    spokenText: spoken.replace(/\s+/gu, " ").replace(/\s+([,.;:!?])/gu, "$1").trim(),
    droppedControls: [...dropped],
    allowedControls: [...new Set(kept)],
  };
}

export interface SpeechTakeDecision {
  decision: SpeechGuardDecision;
  reason: SpeechGuardReason;
}

/** The decision table, in precedence order; it never decides to redraw twice on its own. */
export function evaluateSpeechTake(input: {
  analysis: SpeechAudioAnalysis;
  expectedSeconds: number;
  settings: Pick<SpeechOutputGuardSettings, "silenceDbfs" | "silenceMs" | "shortReplyRatio" | "pitchJumpSemitones">;
}): SpeechTakeDecision {
  const { analysis, expectedSeconds, settings } = input;
  if (analysis.voicedSeconds < 0.15 || analysis.rmsDbfs < settings.silenceDbfs) {
    return { decision: "stop", reason: "silent-take" };
  }
  if (analysis.trailingSilenceSeconds >= settings.silenceMs / 1_000) {
    return { decision: "redraw", reason: "ended-in-silence" };
  }
  if (analysis.voicedSeconds < expectedSeconds * settings.shortReplyRatio) {
    return { decision: "redraw", reason: "short-reply" };
  }
  if (analysis.pitchJumpSemitones >= settings.pitchJumpSemitones) {
    return { decision: "redraw", reason: "pitch-register-jump" };
  }
  return { decision: "accept", reason: "clear" };
}

export function attemptReport(input: {
  attempt: number;
  analysis: SpeechAudioAnalysis;
  expectedSeconds: number;
  decision: SpeechTakeDecision;
  bound?: SpeechGuardAttemptReport["bound"];
}): SpeechGuardAttemptReport {
  return {
    attempt: input.attempt,
    durationSeconds: input.analysis.durationSeconds,
    voicedSeconds: input.analysis.voicedSeconds,
    expectedSeconds: input.expectedSeconds,
    rmsDbfs: input.analysis.rmsDbfs,
    trailingSilenceSeconds: input.analysis.trailingSilenceSeconds,
    longestSilenceSeconds: input.analysis.longestSilenceSeconds,
    medianPitchHz: input.analysis.medianPitchHz,
    startPitchHz: input.analysis.startPitchHz,
    endPitchHz: input.analysis.endPitchHz,
    pitchJumpSemitones: input.analysis.pitchJumpSemitones,
    decision: input.decision.decision,
    reason: input.decision.reason,
    ...(input.bound ? { bound: input.bound } : {}),
  };
}

/** The report Main logs and the renderer may show; it never contains the spoken text. */
export function emptyGuardReport(droppedControls: string[], allowedControls: string[]): SpeechOutputGuardReport {
  return { attempts: [], redraws: 0, elapsedMs: 0, droppedControls, allowedControls, stopped: false };
}

/** Human wording for a reason; the report keeps the machine value. */
export function describeGuardReason(reason: SpeechGuardReason): string {
  switch (reason) {
    case "clear":
      return "the take passed every guard";
    case "silent-take":
      return "the take was silent";
    case "ended-in-silence":
      return "the reply ended in silence";
    case "short-reply":
      return "the reply was much shorter than its text";
    case "pitch-register-jump":
      return "the reply jumped pitch register";
  }
}
