// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Consented #1271 voice-profile and #1636 designed-voice verification for OmniVoice
// (row #3275, specs/omni-speech-and-streaming-asr.md). Async I/O only.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { VOICE_PROFILE_CONSENT_STATEMENT, designedVoiceIdSchema, voiceProfileIdSchema } from "@orvlet/shared";

export interface VerifiedVoiceProfile {
  readonly id: string;
  readonly name: string;
  readonly referencePath: string;
  readonly referenceSha256: string;
  readonly transcript: string;
  readonly consent: {
    readonly statement: string;
    readonly givenAt: string;
    readonly source: "file" | "recording";
    readonly originalName: string;
  };
}

export interface VerifiedDesignedVoice {
  readonly id: string;
  readonly name: string;
  readonly referencePath: string;
  readonly referenceSha256: string;
  readonly transcript: string;
  readonly description: string;
}

export function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

/** Verifies a stored #1271 voice profile's consent record and reference WAV SHA-256 before synthesis. */
export async function verifyConsentedVoiceProfile(
  dataRoot: string,
  profileId: string,
): Promise<
  | { readonly ok: true; readonly profile: VerifiedVoiceProfile }
  | { readonly ok: false; readonly code: "profile-missing" | "consent-missing" | "reference-changed"; readonly message: string }
> {
  if (!voiceProfileIdSchema.safeParse(profileId).success) {
    return { ok: false, code: "profile-missing", message: `Unknown voice profile "${profileId}".` };
  }
  const dir = join(dataRoot, "voice-profiles", profileId);
  const raw = await readFile(join(dir, "profile.json"), "utf8").catch(() => null);
  if (raw === null) return { ok: false, code: "profile-missing", message: `Unknown voice profile "${profileId}".` };
  let parsed: {
    format?: unknown;
    id?: unknown;
    name?: unknown;
    reference?: { sha256?: unknown; transcript?: unknown };
    consent?: { statement?: unknown; givenAt?: unknown; source?: unknown; originalName?: unknown };
  };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return { ok: false, code: "consent-missing", message: `Voice profile "${profileId}" has no valid consent record.` };
  }
  if (
    parsed.format !== "orvlet.voice-profile" ||
    parsed.id !== profileId ||
    parsed.consent?.statement !== VOICE_PROFILE_CONSENT_STATEMENT
  ) {
    return { ok: false, code: "consent-missing", message: `Voice profile "${profileId}" has no valid consent record.` };
  }
  const referencePath = join(dir, "reference.wav");
  const bytes = await readFile(referencePath).catch(() => null);
  if (!bytes || typeof parsed.reference?.sha256 !== "string" || sha256Hex(bytes) !== parsed.reference.sha256) {
    return {
      ok: false,
      code: "reference-changed",
      message: `The reference clip of voice profile "${profileId}" is missing or changed; create the profile again.`,
    };
  }
  return {
    ok: true,
    profile: {
      id: profileId,
      name: String(parsed.name ?? ""),
      referencePath,
      referenceSha256: parsed.reference.sha256,
      transcript: String(parsed.reference.transcript ?? ""),
      consent: {
        statement: VOICE_PROFILE_CONSENT_STATEMENT,
        givenAt: String(parsed.consent.givenAt ?? ""),
        source: parsed.consent.source === "recording" ? "recording" : "file",
        originalName: String(parsed.consent.originalName ?? ""),
      },
    },
  };
}

/** Verifies a stored #1636 synthetic designed voice and its clip SHA-256 before synthesis. */
export async function verifyDesignedVoiceForOmniVoice(
  dataRoot: string,
  voiceId: string,
): Promise<
  | { readonly ok: true; readonly voice: VerifiedDesignedVoice }
  | { readonly ok: false; readonly code: "voice-missing" | "reference-changed"; readonly message: string }
> {
  if (!designedVoiceIdSchema.safeParse(voiceId).success) {
    return { ok: false, code: "voice-missing", message: `Unknown designed voice "${voiceId}".` };
  }
  const dir = join(dataRoot, "designed-voices", voiceId);
  const raw = await readFile(join(dir, "voice.json"), "utf8").catch(() => null);
  if (raw === null) return { ok: false, code: "voice-missing", message: `Unknown designed voice "${voiceId}".` };
  let parsed: {
    format?: unknown;
    id?: unknown;
    origin?: unknown;
    name?: unknown;
    description?: unknown;
    reference?: { sha256?: unknown; transcript?: unknown };
  };
  try {
    parsed = JSON.parse(raw) as typeof parsed;
  } catch {
    return { ok: false, code: "voice-missing", message: `Designed voice "${voiceId}" is damaged.` };
  }
  if (parsed.format !== "orvlet.designed-voice" || parsed.id !== voiceId || parsed.origin !== "designed") {
    return { ok: false, code: "voice-missing", message: `Designed voice "${voiceId}" is damaged.` };
  }
  const referencePath = join(dir, "voice.wav");
  const bytes = await readFile(referencePath).catch(() => null);
  if (!bytes || typeof parsed.reference?.sha256 !== "string" || sha256Hex(bytes) !== parsed.reference.sha256) {
    return { ok: false, code: "reference-changed", message: `The clip of designed voice "${voiceId}" is missing or changed.` };
  }
  return {
    ok: true,
    voice: {
      id: voiceId,
      name: String(parsed.name ?? ""),
      referencePath,
      referenceSha256: parsed.reference.sha256,
      transcript: String(parsed.reference.transcript ?? ""),
      description: String(parsed.description ?? ""),
    },
  };
}
