// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Pure language-hint validation, Qwen3-ASR TypeScript contract, transcript tokenization, and
// deterministic JSON/SRT/VTT/TSV formatters for Qwen3-ForcedAligner-0.6B (row #3275).

import { isAbsolute } from "node:path";
import type { TranscriptAlignmentOutputFormat } from "@orvlet/shared";

const BCP47_RE = /^([a-zA-Z]{2,3})(?:-([a-zA-Z]{4}))?(?:-([a-zA-Z]{2}|\d{3}))?(?:-([a-zA-Z0-9]{5,8}))*$/u;

export const QWEN_FORCED_ALIGNER_ID = "qwen3-forced-aligner-0.6b" as const;

export const QWEN3_ASR_LANGUAGE_HINT_MAP: Readonly<Record<string, string>> = {
  ar: "Arabic", cs: "Czech", da: "Danish", de: "German", el: "Greek", en: "English",
  es: "Spanish", fa: "Persian", fi: "Finnish", fr: "French", hi: "Hindi", hu: "Hungarian",
  id: "Indonesian", it: "Italian", ja: "Japanese", ko: "Korean", ms: "Malay", mk: "Macedonian", fil: "Filipino", nl: "Dutch",
  pl: "Polish", pt: "Portuguese", ro: "Romanian", ru: "Russian", sv: "Swedish",
  th: "Thai", tr: "Turkish", vi: "Vietnamese", yue: "Cantonese", zh: "Chinese",
};

export interface ValidatedLanguageHint {
  readonly raw: string;
  readonly bcp47: string;
  readonly primarySubtag: string;
  readonly qwenLanguageName: string | undefined;
}

/** Validates and canonicalizes an optional BCP-47 / ISO-639 language hint. Pure. */
export function validateAsrLanguageHint(
  language: string | undefined,
):
  | { readonly ok: true; readonly hint: ValidatedLanguageHint | undefined }
  | { readonly ok: false; readonly code: "invalid-language-hint"; readonly message: string } {
  if (language === undefined) return { ok: true, hint: undefined };
  const trimmed = language.trim();
  if (!trimmed) return { ok: true, hint: undefined };
  if (trimmed.length > 35 || /\p{Cc}/u.test(trimmed)) {
    return { ok: false, code: "invalid-language-hint", message: `Invalid language hint "${language}".` };
  }
  const normalized = trimmed.replaceAll("_", "-");
  if (!BCP47_RE.test(normalized)) {
    return {
      ok: false,
      code: "invalid-language-hint",
      message: `Language hint "${language}" must be a valid BCP-47 / ISO-639 tag (for example "en", "en-US", "zh-Hans", or "ja").`,
    };
  }
  const parts = normalized.split("-");
  const primary = parts[0]!.toLowerCase();
  const bcp47 = parts
    .map((part, idx) => {
      if (idx === 0) return part.toLowerCase();
      if (part.length === 4 && /^[a-zA-Z]{4}$/u.test(part)) return part[0]!.toUpperCase() + part.slice(1).toLowerCase();
      if (part.length === 2 && /^[a-zA-Z]{2}$/u.test(part)) return part.toUpperCase();
      return part.toLowerCase();
    })
    .join("-");
  const mappedKey = bcp47.toLowerCase() === "zh-hk" ? "yue" : primary;
  return { ok: true, hint: { raw: trimmed, bcp47, primarySubtag: primary, qwenLanguageName: QWEN3_ASR_LANGUAGE_HINT_MAP[mappedKey] } };
}

export interface QwenAsrTranscriptionContract {
  readonly modelSpec: string;
  readonly checkpointDir: string;
  readonly languageHint?: ValidatedLanguageHint;
  readonly runnerSupportsLanguageHint: boolean;
  readonly nativeSwiftHookStatus: "not-needed" | "wired";
  readonly nativeSwiftHookNote?: string;
}

/** TypeScript speech-route contract/adapter validating Qwen3-ASR local folder and optional language hint. */
export function buildQwenAsrTranscriptionContract(input: {
  readonly checkpointDir: string;
  readonly language?: string | undefined;
}):
  | { readonly ok: true; readonly contract: QwenAsrTranscriptionContract }
  | { readonly ok: false; readonly code: "invalid-input" | "invalid-language-hint"; readonly message: string } {
  const dir = input.checkpointDir.trim();
  if (!dir || !isAbsolute(dir) || /\p{Cc}/u.test(dir) || dir.length > 1000) {
    return { ok: false, code: "invalid-input", message: "Qwen3-ASR requires an absolute local checkpoint folder." };
  }
  const validated = validateAsrLanguageHint(input.language);
  if (!validated.ok) return validated;
  if (validated.hint && !validated.hint.qwenLanguageName) return { ok: false, code: "invalid-language-hint", message: "Unsupported Qwen3-ASR language hint." };
  const hasHint = validated.hint !== undefined;
  return {
    ok: true,
    contract: {
      modelSpec: `qwen3-asr:${dir}`,
      checkpointDir: dir,
      ...(validated.hint ? { languageHint: validated.hint } : {}),
      runnerSupportsLanguageHint: true,
      nativeSwiftHookStatus: hasHint ? "wired" : "not-needed",
    },
  };
}

/** Matches Orvlet's alignment tokenization: standalone punctuation joins its preceding word. Pure. */
export function tokenizeSuppliedTranscriptWords(transcript: string): string[] {
  const words: string[] = [];
  let prefix = "";
  for (const part of transcript.split(/\p{White_Space}+/u).filter(Boolean)) {
    if (!/[\p{L}\p{N}]/u.test(part.normalize("NFD"))) {
      if (words.length > 0) words[words.length - 1] += part;
      else prefix += part;
    } else {
      words.push(prefix + part);
      prefix = "";
    }
  }
  return words;
}

export interface AlignedWordSegment {
  readonly index: number;
  readonly text: string;
  readonly startSeconds: number | null;
  readonly endSeconds: number | null;
  readonly confidence?: number;
}

export interface QwenForcedAlignmentData {
  readonly model: string;
  readonly backend: typeof QWEN_FORCED_ALIGNER_ID;
  readonly fallbackUsed: false;
  readonly text: string;
  readonly durationSeconds: number;
  readonly language: string;
  readonly languageHint?: string;
  readonly audioSha256: string;
  readonly words: readonly AlignedWordSegment[];
  readonly mismatches: {
    readonly unmatchedTranscriptWords: readonly string[];
    readonly extraRecognizedWords: readonly string[];
  };
}

export type AlignmentFormatResult =
  | { readonly ok: true; readonly format: TranscriptAlignmentOutputFormat; readonly text: string }
  | { readonly ok: false; readonly code: "unmatched-word-export-refused"; readonly message: string; readonly unmatchedWords: readonly string[] };

function formatTimestamp(seconds: number, decimalSep: "," | "."): string {
  const totalMs = Math.max(0, Math.round(seconds * 1_000));
  const hours = String(Math.floor(totalMs / 3_600_000)).padStart(2, "0");
  const minutes = String(Math.floor(totalMs / 60_000) % 60).padStart(2, "0");
  const secs = String(Math.floor(totalMs / 1_000) % 60).padStart(2, "0");
  const ms = String(totalMs % 1_000).padStart(3, "0");
  return `${hours}:${minutes}:${secs}${decimalSep}${ms}`;
}

function ensureAllWordsTimed(data: QwenForcedAlignmentData): { ok: true } | Extract<AlignmentFormatResult, { ok: false }> {
  const missing = data.words.filter((word) => word.startSeconds === null || word.endSeconds === null).map((word) => word.text);
  return missing.length > 0
    ? { ok: false, code: "unmatched-word-export-refused", message: `Subtitle export refused: ${missing.length} supplied word(s) have no timing; export as JSON to inspect mismatches.`, unmatchedWords: missing }
    : { ok: true };
}

export function formatAlignmentJson(data: QwenForcedAlignmentData): string {
  return `${JSON.stringify(
    {
      model: data.model,
      backend: data.backend,
      fallbackUsed: data.fallbackUsed,
      text: data.text,
      duration: data.durationSeconds,
      language: data.language,
      ...(data.languageHint ? { languageHint: data.languageHint } : {}),
      words: data.words.map((word) => ({ text: word.text, start: word.startSeconds, end: word.endSeconds, ...(word.confidence !== undefined ? { confidence: word.confidence } : {}) })),
      mismatches: { unmatched_transcript_words: data.mismatches.unmatchedTranscriptWords, extra_recognized_words: data.mismatches.extraRecognizedWords },
    },
    null,
    2,
  )}\n`;
}

export function formatAlignmentSrt(data: QwenForcedAlignmentData): AlignmentFormatResult {
  const check = ensureAllWordsTimed(data);
  if (!check.ok) return check;
  const cues = data.words.map((w) => `${w.index}\n${formatTimestamp(w.startSeconds!, ",")} --> ${formatTimestamp(w.endSeconds!, ",")}\n${w.text}`);
  return { ok: true, format: "srt", text: `${cues.join("\n\n")}\n` };
}

export function formatAlignmentVtt(data: QwenForcedAlignmentData): AlignmentFormatResult {
  const check = ensureAllWordsTimed(data);
  if (!check.ok) return check;
  const cues = data.words.map((w) => `${formatTimestamp(w.startSeconds!, ".")} --> ${formatTimestamp(w.endSeconds!, ".")}\n${w.text}`);
  return { ok: true, format: "vtt", text: `WEBVTT\n\n${cues.join("\n\n")}\n` };
}

export function formatAlignmentTsv(data: QwenForcedAlignmentData): AlignmentFormatResult {
  const check = ensureAllWordsTimed(data);
  if (!check.ok) return check;
  const encodeCell = (word: string) => (/[\t\n\r"]/u.test(word) ? `"${word.replaceAll('"', '""')}"` : word);
  const rows = data.words.map((w) => `${w.index}\t${encodeCell(w.text)}\t${w.startSeconds!.toFixed(3)}\t${w.endSeconds!.toFixed(3)}`);
  return { ok: true, format: "tsv", text: `index\tword\tstart_seconds\tend_seconds\n${rows.join("\n")}\n` };
}

export function formatAlignmentOutput(data: QwenForcedAlignmentData, format: TranscriptAlignmentOutputFormat): AlignmentFormatResult {
  if (format === "json") return { ok: true, format: "json", text: formatAlignmentJson(data) };
  if (format === "srt") return formatAlignmentSrt(data);
  if (format === "vtt") return formatAlignmentVtt(data);
  return formatAlignmentTsv(data);
}
