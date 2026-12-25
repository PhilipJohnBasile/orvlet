/**
 * The user's VRM character for the voice avatar (specs/voice-avatar.md, "VRM 3D character from
 * disk"). Main owns the file: it checks the chosen `.vrm`, copies it atomically under
 * `<userData>/voice-avatar/` with its metadata, re-checks the copy's SHA-256 before handing the bytes
 * to a renderer and deletes only its own two files. Renderers never see a path.
 */
import { createHash, randomUUID } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, join } from "node:path";
import {
  checkVoiceAvatarCharacter,
  VOICE_AVATAR_CHARACTER_MAX_BYTES,
  voiceAvatarCharacterSchema,
  type VoiceAvatarCharacter,
  type VoiceAvatarCharacterChooseResult,
} from "@orvlet/shared";

export interface VoiceAvatarCharacterStore {
  get(): Promise<VoiceAvatarCharacter | null>;
  /** Checks and copies the file at `sourcePath` (the dialog's choice); an earlier character stays on refusal. */
  adopt(sourcePath: string): Promise<VoiceAvatarCharacterChooseResult>;
  read(): Promise<Uint8Array | null>;
  remove(): Promise<void>;
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** Reads at most `limit + 1` bytes so an oversized file is refused without reading it whole. */
async function readBounded(path: string, limit: number): Promise<Uint8Array | "too-large"> {
  const handle = await open(path, "r");
  try {
    const size = (await handle.stat()).size;
    if (size > limit) return "too-large";
    const buffer = Buffer.alloc(size);
    let offset = 0;
    while (offset < size) {
      const { bytesRead } = await handle.read(buffer, offset, size - offset, offset);
      if (bytesRead === 0) break;
      offset += bytesRead;
    }
    return new Uint8Array(buffer.buffer, buffer.byteOffset, offset);
  } finally {
    await handle.close();
  }
}

export function createVoiceAvatarCharacterStore(options: {
  directory: string;
  now?: () => number;
  logger?: { warn(message: string): void };
}): VoiceAvatarCharacterStore {
  const file = join(options.directory, "character.vrm");
  const metadata = join(options.directory, "character.json");
  const now = options.now ?? Date.now;
  const get = async (): Promise<VoiceAvatarCharacter | null> => {
    const text = await readFile(metadata, "utf8").catch(() => null);
    if (text === null) return null;
    try {
      const parsed = voiceAvatarCharacterSchema.safeParse(JSON.parse(text));
      return parsed.success ? parsed.data : null;
    } catch {
      return null;
    }
  };
  const writeAtomic = async (path: string, data: Uint8Array | string) => {
    const temporary = `${path}.${randomUUID()}.tmp`;
    await writeFile(temporary, data);
    await rename(temporary, path);
  };
  return {
    get,
    async adopt(sourcePath) {
      let bytes: Uint8Array | "too-large";
      try {
        bytes = await readBounded(sourcePath, VOICE_AVATAR_CHARACTER_MAX_BYTES);
      } catch {
        return { ok: false, problem: "failed", message: "The character file could not be read." };
      }
      if (bytes === "too-large") return { ok: false, problem: "too-large", message: "This character file is larger than 64 MB." };
      const checked = checkVoiceAvatarCharacter(bytes);
      if (!checked.ok) return { ok: false, problem: checked.problem, message: checked.message };
      const character: VoiceAvatarCharacter = {
        fileName: basename(sourcePath).slice(0, 255),
        bytes: bytes.byteLength,
        sha256: sha256(bytes),
        vrmVersion: checked.vrmVersion,
        title: checked.title,
        authors: checked.authors,
        licence: checked.licence,
        chosenAt: now(),
      };
      try {
        await mkdir(options.directory, { recursive: true });
        await writeAtomic(file, bytes);
        await writeAtomic(metadata, `${JSON.stringify(character, null, 2)}\n`);
      } catch {
        return { ok: false, problem: "failed", message: "The character file could not be saved." };
      }
      return { ok: true, character };
    },
    async read() {
      const character = await get();
      if (!character) return null;
      const info = await stat(file).catch(() => null);
      if (!info || info.size !== character.bytes) return null;
      const bytes = new Uint8Array(await readFile(file));
      if (sha256(bytes) !== character.sha256) {
        options.logger?.warn("The saved voice avatar character does not match its recorded SHA-256; it is not shown.");
        return null;
      }
      return bytes;
    },
    async remove() {
      await rm(metadata, { force: true });
      await rm(file, { force: true });
    },
  };
}
