// Encrypted cold prompt-cache snapshots (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
// snapshots"): Main owns the key. It is kept in a file encrypted with the OS credential store and
// handed to every engine start on the private control channel; it is never logged, written to
// settings or sent to the renderer. Without OS-backed encryption no key exists, and the engine then
// keeps prompt caches in memory only.
import { randomBytes } from "node:crypto";
import { mkdir, open, readFile, rename, rm, stat } from "node:fs/promises";
import { dirname } from "node:path";
import {
  ORVLET_PROMPT_CACHE_KEY_UNAVAILABLE,
  orvletEnginePromptCacheEncryptionSchema,
  orvletPromptCacheKeyFileSchema,
  type OrvletPromptCacheEncryptionStatus,
} from "@orvlet/shared";

export interface PromptCacheKeyEncryption {
  encrypt(plaintext: string): Promise<string>;
  decrypt(ciphertext: string): Promise<string>;
}

interface KeyMaterial {
  keyId: string;
  /** 32 random bytes, base64. */
  key: string;
}

/** The running engine, as far as the key is concerned (never starts one). */
export interface PromptCacheKeyEngine {
  /** `promptCacheKeySet`; undefined when no engine runs. */
  setPromptCacheKey(key: KeyMaterial | null): Promise<unknown>;
  /** Re-sends the options built from the saved settings to a running engine. */
  reconfigure(): Promise<void>;
}

type Logger = { info(message: string): void; warn(message: string): void };

const KEY_PATTERN = /^[A-Za-z0-9+/]{43}=$/u;

export function createOrvletEnginePromptCacheKey(options: {
  filePath: string;
  encryption: PromptCacheKeyEncryption;
  osEncryptionAvailable: () => boolean;
  engine: PromptCacheKeyEngine;
  logger: Logger;
}) {
  let enabled = false;
  let material: KeyMaterial | null = null;
  let error: string | undefined;
  let engineKeyId: string | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  const serialized = <T>(work: () => Promise<T>): Promise<T> => {
    const next = queue.then(work, work);
    queue = next.catch(() => undefined);
    return next;
  };

  const generate = (): KeyMaterial => ({
    keyId: randomBytes(8).toString("hex"),
    key: randomBytes(32).toString("base64"),
  });

  /** The saved key, null when there is no file; throws when a file exists but cannot be opened. */
  const read = async (): Promise<KeyMaterial | null> => {
    let text: string;
    try {
      text = await readFile(options.filePath, "utf8");
    } catch (readError) {
      if ((readError as NodeJS.ErrnoException).code === "ENOENT") return null;
      throw readError;
    }
    const file = orvletPromptCacheKeyFileSchema.parse(JSON.parse(text));
    const key = await options.encryption.decrypt(file.sealedKey);
    if (!KEY_PATTERN.test(key) || Buffer.from(key, "base64").length !== 32) throw new Error("invalid key");
    return { keyId: file.keyId, key };
  };

  const write = async (next: KeyMaterial): Promise<void> => {
    const sealedKey = await options.encryption.encrypt(next.key);
    const body = `${JSON.stringify(orvletPromptCacheKeyFileSchema.parse({ schemaVersion: 1, keyId: next.keyId, sealedKey }), null, 2)}\n`;
    await mkdir(dirname(options.filePath), { recursive: true, mode: 0o700 });
    const temporary = `${options.filePath}.${randomBytes(8).toString("hex")}.tmp`;
    const handle = await open(temporary, "wx", 0o600);
    try {
      await handle.writeFile(body, "utf8");
      await handle.sync();
    } finally {
      await handle.close();
    }
    try {
      await rename(temporary, options.filePath);
    } catch (renameError) {
      await rm(temporary, { force: true });
      throw renameError;
    }
  };

  /** Overwrites the key file with zeros before unlinking it (the content is already OS-encrypted). */
  const wipeFile = async (): Promise<void> => {
    const size = await stat(options.filePath).then((info) => info.size, () => -1);
    if (size < 0) return;
    try {
      const handle = await open(options.filePath, "r+");
      try {
        await handle.write(Buffer.alloc(size), 0, size, 0);
        await handle.sync();
      } finally {
        await handle.close();
      }
    } finally {
      await rm(options.filePath, { force: true });
    }
  };

  /** The key to use, creating it once when there is no file. An unreadable file is never replaced silently. */
  const ensure = async (): Promise<KeyMaterial | null> => {
    if (material) return material;
    if (!options.osEncryptionAvailable()) {
      error = "macOS Keychain encryption is unavailable, so no key for encrypted prompt caches can be kept.";
      return null;
    }
    try {
      material = await read();
    } catch {
      error = "The key for encrypted prompt caches could not be read from the Keychain. Replace the key to start over; saved prompt caches are erased.";
      return null;
    }
    if (!material) {
      const next = generate();
      try {
        await write(next);
      } catch {
        error = "The key for encrypted prompt caches could not be saved.";
        return null;
      }
      material = next;
      options.logger.info(`[prompt-cache-key] created key ${next.keyId}`);
    }
    error = undefined;
    return material;
  };

  const record = (answer: unknown): void => {
    const parsed = orvletEnginePromptCacheEncryptionSchema.safeParse(answer);
    engineKeyId = parsed.success ? (parsed.data.keyId ?? null) : null;
  };

  const status = (): OrvletPromptCacheEncryptionStatus => ({
    enabled,
    osEncryptionAvailable: options.osEncryptionAvailable(),
    keyAvailable: material !== null,
    keyId: material?.keyId ?? null,
    engineKeyId,
    ...(enabled && !material ? { error: error ?? ORVLET_PROMPT_CACHE_KEY_UNAVAILABLE } : {}),
  });

  /** Hands the current key, or none, to a running engine. */
  const push = async (): Promise<void> => {
    const key = enabled ? await ensure() : null;
    try {
      record(await options.engine.setPromptCacheKey(key));
    } catch {
      engineKeyId = null;
      options.logger.warn("[prompt-cache-key] the engine did not take the prompt-cache key");
    }
  };

  return {
    /** The saved setting at launch or after a change. Turning it off erases the key after the engine wiped its sealed snapshots. */
    setEnabled(next: boolean): Promise<void> {
      return serialized(async () => {
        const changed = next !== enabled;
        enabled = next;
        if (next) {
          await push();
          if (changed) await options.engine.reconfigure();
          return;
        }
        if (changed) await options.engine.reconfigure();
        await push();
        material = null;
        error = undefined;
        await wipeFile().catch(() => options.logger.warn("[prompt-cache-key] the old key file could not be removed"));
      });
    },
    /** Each engine start or reattach: the engine keeps the key in memory only. */
    onEngineRunning(): Promise<void> {
      return serialized(push);
    },
    /** Replace key: a new key; the engine wipes the snapshots sealed with the old one. */
    rotate(): Promise<OrvletPromptCacheEncryptionStatus> {
      return serialized(async () => {
        if (!enabled) throw new Error("Turn on Encrypt saved prompt caches first.");
        if (!options.osEncryptionAvailable()) throw new Error("macOS Keychain encryption is unavailable.");
        const next = generate();
        await write(next);
        material = next;
        error = undefined;
        options.logger.info(`[prompt-cache-key] replaced the key with ${next.keyId}`);
        await push();
        return status();
      });
    },
    status,
  };
}

export type OrvletEnginePromptCacheKey = ReturnType<typeof createOrvletEnginePromptCacheKey>;
