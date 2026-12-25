/**
 * Shared macOS voice permissions, Personal Voice authorization, input device, and recent
 * dictation contracts re-exported by `@orvlet/shared` via `voiceInput.ts`.
 */
import { z } from "zod";

export const voicePermissionKindSchema = z.enum(["microphone", "speechRecognition"]);
export type VoicePermissionKind = z.infer<typeof voicePermissionKindSchema>;

export const voicePermissionStateSchema = z.enum([
  "granted",
  "denied",
  "restricted",
  "notDetermined",
  "notRequired",
]);
export type VoicePermissionState = z.infer<typeof voicePermissionStateSchema>;

export const personalVoiceAuthorizationStateSchema = z.enum(["notDetermined", "denied", "unsupported", "authorized"]);
export type PersonalVoiceAuthorizationState = z.infer<typeof personalVoiceAuthorizationStateSchema>;
export type PersonalVoiceAuthorizationResult =
  | { ok: true; authorization: PersonalVoiceAuthorizationState }
  | { ok: false; message: string };

/** A connected audio input device, as the helper's `inputDevices` lists it (Core Audio UID and name). */
export const voiceInputDeviceSchema = z.object({
  id: z.string().min(1).max(512),
  name: z.string().max(512),
  isDefault: z.boolean(),
});
export type VoiceInputDevice = z.infer<typeof voiceInputDeviceSchema>;

export const voiceHelperInputDevicesResultSchema = z.object({
  devices: z.array(voiceInputDeviceSchema).max(64),
});

/** One entry of Settings → Voice → Recent dictations (kept in Main's memory only). */
export interface VoiceRecentDictation {
  id: string;
  /** When the dictation ended (epoch ms). */
  timestamp: number;
  text: string;
  durationSeconds?: number;
}

/** Settings → Voice → Microphone: the connected inputs, or why they cannot be listed. */
export type VoiceInputDevicesResult =
  | { ok: true; devices: VoiceInputDevice[] }
  | { ok: false; message: string };

export const voiceHelperPermissionResultSchema = z.object({ status: voicePermissionStateSchema });
