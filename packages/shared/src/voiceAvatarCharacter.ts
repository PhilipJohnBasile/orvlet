/**
 * A user-supplied VRM character for the voice avatar (specs/voice-avatar.md, "VRM 3D character from
 * disk"): the metadata Main keeps for the copied file, and the pure GLB/VRM header check Main runs
 * before copying it. Nothing here reads files.
 */
import { z } from "zod";

/** Largest VRM file Orvlet copies (bytes). */
export const VOICE_AVATAR_CHARACTER_MAX_BYTES = 64 * 1024 * 1024;

export const voiceAvatarCharacterSchema = z
  .object({
    fileName: z.string().min(1).max(255),
    bytes: z.number().int().positive().max(VOICE_AVATAR_CHARACTER_MAX_BYTES),
    sha256: z.string().regex(/^[0-9a-f]{64}$/u),
    vrmVersion: z.enum(["0.x", "1.0"]),
    title: z.string().max(200).nullable(),
    authors: z.array(z.string().max(200)).max(16),
    licence: z.string().max(500).nullable(),
    chosenAt: z.number().int().nonnegative(),
  })
  .strict();
export type VoiceAvatarCharacter = z.infer<typeof voiceAvatarCharacterSchema>;

export type VoiceAvatarCharacterChooseResult =
  | { ok: true; character: VoiceAvatarCharacter }
  | { ok: false; problem: "cancelled" | "invalid" | "too-large" | "failed"; message: string };

export type VoiceAvatarCharacterCheck =
  | { ok: true; vrmVersion: "0.x" | "1.0"; title: string | null; authors: string[]; licence: string | null }
  | { ok: false; problem: "invalid" | "too-large"; message: string };

const text = (value: unknown, max: number): string | null =>
  typeof value === "string" && value.trim() ? value.trim().slice(0, max) : null;

/**
 * Checks a VRM file's bytes: a glTF 2.0 binary whose declared length is the file's, a first JSON
 * chunk, and a VRM 1.0 (`VRMC_vrm`) or 0.x (`VRM`) extension with a humanoid and meta.
 */
export function checkVoiceAvatarCharacter(bytes: Uint8Array): VoiceAvatarCharacterCheck {
  const invalid = (message: string) => ({ ok: false as const, problem: "invalid" as const, message });
  if (bytes.byteLength > VOICE_AVATAR_CHARACTER_MAX_BYTES) {
    return { ok: false, problem: "too-large", message: "This character file is larger than 64 MB." };
  }
  if (bytes.byteLength < 20) return invalid("This is not a VRM character file.");
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (view.getUint32(0, true) !== 0x46546c67) return invalid("This is not a VRM character file (no glTF binary header).");
  if (view.getUint32(4, true) !== 2) return invalid("Only glTF 2.0 VRM files are supported.");
  if (view.getUint32(8, true) !== bytes.byteLength) return invalid("This character file is truncated or has extra bytes.");
  const jsonLength = view.getUint32(12, true);
  if (view.getUint32(16, true) !== 0x4e4f534a || 20 + jsonLength > bytes.byteLength) {
    return invalid("This character file has no readable glTF JSON chunk.");
  }
  let gltf: Record<string, unknown>;
  try {
    gltf = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(bytes.subarray(20, 20 + jsonLength))) as Record<string, unknown>;
  } catch {
    return invalid("This character file's glTF JSON cannot be read.");
  }
  const used = Array.isArray(gltf.extensionsUsed) ? gltf.extensionsUsed : [];
  const extensions = (gltf.extensions ?? {}) as Record<string, Record<string, unknown> | undefined>;
  if (used.includes("VRMC_vrm") && extensions.VRMC_vrm) {
    const vrm = extensions.VRMC_vrm;
    const meta = (vrm.meta ?? null) as Record<string, unknown> | null;
    if (!vrm.humanoid || !meta) return invalid("This VRM 1.0 file has no humanoid or meta.");
    return {
      ok: true,
      vrmVersion: "1.0",
      title: text(meta.name, 200),
      authors: Array.isArray(meta.authors) ? meta.authors.flatMap((author) => text(author, 200) ?? []).slice(0, 16) : [],
      licence: text(meta.licenseUrl, 500),
    };
  }
  if (used.includes("VRM") && extensions.VRM) {
    const vrm = extensions.VRM;
    const meta = (vrm.meta ?? null) as Record<string, unknown> | null;
    if (!vrm.humanoid || !meta) return invalid("This VRM 0.x file has no humanoid or meta.");
    const author = text(meta.author, 200);
    return {
      ok: true,
      vrmVersion: "0.x",
      title: text(meta.title, 200),
      authors: author ? [author] : [],
      licence: text(meta.licenseName, 200) ?? text(meta.otherLicenseUrl, 500),
    };
  }
  return invalid("This glTF file is not a VRM character (no VRM extension).");
}
