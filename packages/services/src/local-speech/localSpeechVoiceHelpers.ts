// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// CLI output parsers, voice profile summary validation, and designed-voice CLI helpers for
// `createLocalSpeechService` (specs/local-speech-routes.md).

import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
  VOICE_PROFILE_CONSENT_STATEMENT,
  designedVoiceIdSchema,
  voicePreviewIdSchema,
  type DesignedVoiceRenameRequest,
  type DesignedVoiceResult,
  type DesignedVoiceSaveRequest,
  type DesignedVoicesResult,
  type DesignedVoiceSummary,
  type LocalSpeechActionResult,
  type VoiceDesignRequest,
  type VoiceDesignResult,
  type VoicePreviewAudioResult,
  type VoicePreviewSampleRequest,
  type VoicePreviewsResult,
  type VoicePreviewSummary,
  type VoiceProfileSummary,
} from "@orvlet/shared";

export interface CliRun {
  code: number | null;
  stdout: string;
  stderr: string;
  cancelled: boolean;
}

export const NO_PYTHON_MESSAGE = "Choose a Python with mlx-audio in Settings → Voice → Local speech models.";

/** The CLI's reason: its first stderr line (`model-missing: …`, `missing-package: …`). */
export function reasonOf(run: CliRun): { message: string; code?: string } {
  const lines = (run.stderr.trim() || run.stdout.trim())
    .split("\n")
    .map((entry) => entry.trim())
    .filter((entry) => entry.length > 0 && !entry.startsWith("(node:") && !entry.startsWith("(Use `node"));
  const line = lines.find((entry) => /^[a-z][a-z0-9-]+: /u.test(entry)) ?? lines[0] ?? "";
  const match = /^([a-z][a-z0-9-]+): /u.exec(line);
  return {
    message: (line || `orvlet speech exited ${run.code ?? "without a code"}.`).slice(0, 2_000),
    ...(match ? { code: match[1] } : {}),
  };
}

export function profileSummary(profile: unknown): VoiceProfileSummary | null {
  const value = profile as {
    id?: unknown;
    name?: unknown;
    createdAt?: unknown;
    reference?: { seconds?: unknown; transcript?: unknown };
    consent?: { source?: unknown; givenAt?: unknown; originalName?: unknown; statement?: unknown };
  };
  if (typeof value?.id !== "string" || typeof value.name !== "string") return null;
  if (value.consent?.statement !== VOICE_PROFILE_CONSENT_STATEMENT) return null;
  return {
    id: value.id,
    name: value.name,
    createdAt: String(value.createdAt ?? ""),
    seconds: Number(value.reference?.seconds ?? 0),
    transcript: String(value.reference?.transcript ?? ""),
    consent: {
      source: value.consent.source === "recording" ? "recording" : "file",
      givenAt: String(value.consent.givenAt ?? ""),
      originalName: String(value.consent.originalName ?? ""),
    },
  };
}

function previewSummary(value: unknown): VoicePreviewSummary | null {
  const preview = value as { id?: unknown; description?: unknown; text?: unknown; samples?: { index?: unknown; seconds?: unknown }[] };
  if (!voicePreviewIdSchema.safeParse(preview?.id).success || !Array.isArray(preview.samples)) return null;
  return {
    id: preview.id as string,
    description: String(preview.description ?? ""),
    text: String(preview.text ?? ""),
    samples: preview.samples
      .map((sample) => ({ index: Number(sample.index), seconds: Number(sample.seconds ?? 0) }))
      .filter((sample) => Number.isInteger(sample.index)),
  };
}

function designedSummary(value: unknown): DesignedVoiceSummary | null {
  const voice = value as { id?: unknown; name?: unknown; description?: unknown; createdAt?: unknown; origin?: unknown; reference?: { seconds?: unknown } };
  if (!designedVoiceIdSchema.safeParse(voice?.id).success || typeof voice.name !== "string" || voice.origin !== "designed") return null;
  return {
    id: voice.id as string,
    name: voice.name,
    description: String(voice.description ?? ""),
    createdAt: String(voice.createdAt ?? ""),
    seconds: Number(voice.reference?.seconds ?? 0),
  };
}

const lastJson = (run: CliRun): unknown => JSON.parse(run.stdout.trim().split("\n").at(-1) ?? "null");

export function createDesignedVoiceMethods<TConfig extends { python?: string | undefined; voiceDesignModelPath?: string | undefined }>(
  runCli: (args: string[], config: TConfig | Record<string, never>, signal?: AbortSignal) => Promise<CliRun>,
  dataRoot: () => string,
) {
  return {
    async designVoice(config: TConfig, request: VoiceDesignRequest, signal: AbortSignal): Promise<VoiceDesignResult> {
      if (!config.python) return { ok: false, code: "python-missing", message: NO_PYTHON_MESSAGE };
      if (!config.voiceDesignModelPath) {
        return { ok: false, code: "model-missing", message: "model-missing: choose the Qwen3-TTS VoiceDesign folder in Settings → Voice → Local speech models." };
      }
      const run = await runCli(
        ["voice", "design", "--description", request.description, "--model-dir", config.voiceDesignModelPath, "--samples", String(request.samples), "--json"],
        config,
        signal,
      );
      if (run.cancelled || signal.aborted) return { ok: false, message: "Voice design was cancelled.", cancelled: true };
      if (run.code !== 0) return { ok: false, ...reasonOf(run) };
      try {
        const preview = previewSummary(lastJson(run));
        return preview ? { ok: true, preview } : { ok: false, message: "orvlet speech voice design returned no preview." };
      } catch {
        return { ok: false, message: "orvlet speech voice design returned no preview." };
      }
    },

    async listVoicePreviews(): Promise<VoicePreviewsResult> {
      const run = await runCli(["voice", "previews", "--json"], {});
      if (run.code !== 0) return { ok: false, message: reasonOf(run).message };
      try {
        const parsed = lastJson(run);
        return { ok: true, previews: (Array.isArray(parsed) ? parsed : []).map(previewSummary).filter((entry): entry is VoicePreviewSummary => entry !== null) };
      } catch {
        return { ok: false, message: "orvlet speech voice previews returned no result." };
      }
    },

    async previewSampleAudio(request: VoicePreviewSampleRequest): Promise<VoicePreviewAudioResult> {
      if (!voicePreviewIdSchema.safeParse(request.previewId).success || !Number.isInteger(request.sample) || request.sample < 1) {
        return { ok: false, message: "Unknown voice preview." };
      }
      try {
        const audio = await readFile(join(dataRoot(), "designed-voices", "previews", request.previewId, `sample-${request.sample}.wav`));
        return { ok: true, audio: new Uint8Array(audio) };
      } catch {
        return { ok: false, message: "That preview sample is gone; design the voice again." };
      }
    },

    async discardVoicePreview(previewId: string): Promise<LocalSpeechActionResult> {
      const run = await runCli(["voice", "discard", previewId], {});
      return run.code === 0 ? { ok: true } : { ok: false, message: reasonOf(run).message };
    },

    async saveDesignedVoice(request: DesignedVoiceSaveRequest): Promise<DesignedVoiceResult> {
      const run = await runCli(["voice", "save", "--preview", request.previewId, "--sample", String(request.sample), "--name", request.name, "--json"], {});
      if (run.code !== 0) return { ok: false, ...reasonOf(run) };
      try {
        const voice = designedSummary(lastJson(run));
        return voice ? { ok: true, voice } : { ok: false, message: "orvlet speech voice save returned no voice." };
      } catch {
        return { ok: false, message: "orvlet speech voice save returned no voice." };
      }
    },

    async listDesignedVoices(): Promise<DesignedVoicesResult> {
      const run = await runCli(["voice", "list", "--json"], {});
      if (run.code !== 0) return { ok: false, message: reasonOf(run).message };
      try {
        const parsed = lastJson(run);
        return { ok: true, voices: (Array.isArray(parsed) ? parsed : []).map(designedSummary).filter((entry): entry is DesignedVoiceSummary => entry !== null) };
      } catch {
        return { ok: false, message: "orvlet speech voice list returned no result." };
      }
    },

    async renameDesignedVoice(request: DesignedVoiceRenameRequest): Promise<DesignedVoiceResult> {
      const run = await runCli(["voice", "rename", request.voiceId, "--name", request.name, "--json"], {});
      if (run.code !== 0) return { ok: false, ...reasonOf(run) };
      try {
        const voice = designedSummary(lastJson(run));
        return voice ? { ok: true, voice } : { ok: false, message: "orvlet speech voice rename returned no voice." };
      } catch {
        return { ok: false, message: "orvlet speech voice rename returned no voice." };
      }
    },

    async deleteDesignedVoice(voiceId: string): Promise<LocalSpeechActionResult> {
      const run = await runCli(["voice", "delete", voiceId], {});
      return run.code === 0 ? { ok: true } : { ok: false, message: reasonOf(run).message };
    },
  };
}
