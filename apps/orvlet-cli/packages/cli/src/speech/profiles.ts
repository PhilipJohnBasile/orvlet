// Consented reference-voice profiles (specs/local-speech-routes.md, "Voice profiles"): a deletable
// folder per profile under the Orvlet data root holding the user's reference clip and the consent
// record. Nothing here uploads, downloads or opens a microphone.
import { createHash, randomUUID } from "node:crypto";
import { chmod, mkdir, readdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { basename, join } from "node:path";
import { frameCount, parseWav } from "@orvlet/shared/audio-edit";

/** The exact statement the user must give with `--consent`; anything else is refused. */
export const VOICE_CONSENT_STATEMENT =
  "I am the speaker in this recording and I consent to Orvlet creating a synthetic voice from it on this Mac.";
export const VOICE_PROFILE_FORMAT = "orvlet.voice-profile";
const MIN_REFERENCE_SECONDS = 2;
const MAX_REFERENCE_SECONDS = 30;
const MAX_REFERENCE_BYTES = 16 * 1024 * 1024;
const PROFILE_ID = /^vp-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/u;

export class SpeechCommandError extends Error {
  constructor(
    message: string,
    readonly exitCode = 1,
    readonly code = "speech-failed",
  ) {
    super(message);
  }
}

export interface VoiceProfile {
  format: typeof VOICE_PROFILE_FORMAT;
  version: 1;
  id: string;
  name: string;
  createdAt: string;
  reference: {
    file: "reference.wav";
    sha256: string;
    bytes: number;
    sampleRate: number;
    channels: number;
    seconds: number;
    /** The exact words spoken in the clip (Qwen3-TTS Base conditions on them). */
    transcript: string;
  };
  consent: {
    statement: string;
    givenAt: string;
    /** `file`: an existing recording the user chose; `recording`: one the user made for this profile. */
    source: "file" | "recording";
    originalName: string;
  };
}

/** The data root's profile folder: `$ORVLET_STORAGE_DIR` or `~/.orvlet`, then `voice-profiles`. */
export function voiceProfilesRoot(env: NodeJS.ProcessEnv): string {
  return join(env.ORVLET_STORAGE_DIR?.trim() || join(env.HOME?.trim() || homedir(), ".orvlet"), "voice-profiles");
}

function sha256(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function checkId(id: string): string {
  if (!PROFILE_ID.test(id)) throw new SpeechCommandError(`Unknown voice profile "${id}".`, 1, "profile-missing");
  return id;
}

export async function createVoiceProfile(input: {
  root: string;
  name: string;
  referencePath: string;
  transcript: string;
  consent: string | undefined;
  source: string | undefined;
  now?: () => Date;
}): Promise<VoiceProfile> {
  if (input.consent !== VOICE_CONSENT_STATEMENT) {
    throw new SpeechCommandError(
      `A voice profile needs the speaker's explicit consent. Pass --consent "${VOICE_CONSENT_STATEMENT}" exactly.`,
      2,
      "consent-missing",
    );
  }
  const source = input.source ?? "file";
  if (source !== "file" && source !== "recording") throw new SpeechCommandError("--source must be file or recording.", 2);
  const name = input.name.trim();
  if (!name || [...name].length > 80 || /\p{Cc}/u.test(name)) throw new SpeechCommandError("--name takes one line of at most 80 characters.", 2);
  const transcript = input.transcript.trim();
  if (!transcript || [...transcript].length > 1_000 || /[\p{Cc}]/u.test(transcript.replace(/\s/gu, " "))) {
    throw new SpeechCommandError("--transcript takes the exact words of the clip (at most 1,000 characters).", 2);
  }
  const info = await stat(input.referencePath).catch(() => null);
  if (!info?.isFile()) throw new SpeechCommandError(`The reference clip does not exist: ${input.referencePath}`);
  if (info.size > MAX_REFERENCE_BYTES) throw new SpeechCommandError("The reference clip is larger than 16 MB.");
  const bytes = await readFile(input.referencePath);
  let audio;
  try {
    audio = parseWav(bytes);
  } catch (error) {
    throw new SpeechCommandError(`The reference clip is not a supported WAV file: ${error instanceof Error ? error.message : String(error)}`);
  }
  const seconds = frameCount(audio) / audio.sampleRate;
  if (seconds < MIN_REFERENCE_SECONDS || seconds > MAX_REFERENCE_SECONDS) {
    throw new SpeechCommandError(`The reference clip must be ${MIN_REFERENCE_SECONDS}–${MAX_REFERENCE_SECONDS} seconds long (it is ${seconds.toFixed(2)} s).`);
  }
  const id = `vp-${randomUUID()}`;
  const given = (input.now ?? (() => new Date()))().toISOString();
  const profile: VoiceProfile = {
    format: VOICE_PROFILE_FORMAT,
    version: 1,
    id,
    name,
    createdAt: given,
    reference: {
      file: "reference.wav",
      sha256: sha256(bytes),
      bytes: bytes.length,
      sampleRate: audio.sampleRate,
      channels: audio.channels.length,
      seconds: Number(seconds.toFixed(3)),
      transcript,
    },
    consent: { statement: VOICE_CONSENT_STATEMENT, givenAt: given, source, originalName: basename(input.referencePath) },
  };
  await mkdir(input.root, { recursive: true, mode: 0o700 });
  const staging = join(input.root, `.${id}.staging`);
  await mkdir(staging, { mode: 0o700 });
  try {
    await writeFile(join(staging, "reference.wav"), bytes, { mode: 0o600 });
    await writeFile(join(staging, "profile.json"), `${JSON.stringify(profile, null, 2)}\n`, { mode: 0o600 });
    await rename(staging, join(input.root, id));
    await chmod(join(input.root, id), 0o700);
  } catch (error) {
    await rm(staging, { recursive: true, force: true });
    throw error;
  }
  return profile;
}

/** A profile and the path of its verified reference clip; a changed clip is refused. */
export async function loadVoiceProfile(root: string, id: string): Promise<{ profile: VoiceProfile; referencePath: string }> {
  const dir = join(root, checkId(id));
  const text = await readFile(join(dir, "profile.json"), "utf8").catch(() => null);
  if (text === null) throw new SpeechCommandError(`Unknown voice profile "${id}".`, 1, "profile-missing");
  const profile = JSON.parse(text) as VoiceProfile;
  if (profile.format !== VOICE_PROFILE_FORMAT || profile.id !== id || profile.consent?.statement !== VOICE_CONSENT_STATEMENT) {
    throw new SpeechCommandError(`Voice profile "${id}" has no valid consent record.`, 1, "consent-missing");
  }
  const referencePath = join(dir, "reference.wav");
  const bytes = await readFile(referencePath).catch(() => null);
  if (!bytes || sha256(bytes) !== profile.reference.sha256) {
    throw new SpeechCommandError(`The reference clip of voice profile "${id}" is missing or changed; create the profile again.`, 1, "reference-changed");
  }
  return { profile, referencePath };
}

export async function listVoiceProfiles(root: string): Promise<VoiceProfile[]> {
  const entries = await readdir(root, { withFileTypes: true }).catch(() => []);
  const profiles: VoiceProfile[] = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || !PROFILE_ID.test(entry.name)) continue;
    const text = await readFile(join(root, entry.name, "profile.json"), "utf8").catch(() => null);
    if (!text) continue;
    try {
      const profile = JSON.parse(text) as VoiceProfile;
      if (profile.format === VOICE_PROFILE_FORMAT && profile.id === entry.name) profiles.push(profile);
    } catch {
      // A damaged profile is skipped; delete removes it.
    }
  }
  return profiles.sort((left, right) => left.createdAt.localeCompare(right.createdAt));
}

/** Removes the profile folder: the reference clip and the consent record. */
export async function deleteVoiceProfile(root: string, id: string): Promise<void> {
  const dir = join(root, checkId(id));
  if (!(await stat(dir).catch(() => null))?.isDirectory()) throw new SpeechCommandError(`Unknown voice profile "${id}".`, 1, "profile-missing");
  await rm(dir, { recursive: true, force: true });
}
