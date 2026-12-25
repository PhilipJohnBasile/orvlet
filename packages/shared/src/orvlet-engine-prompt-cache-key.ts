// Encrypted cold prompt-cache snapshots (specs/orvlet-engine-cache-and-reasoning.md, "Encrypted cold
// snapshots"): the Main-owned key file, the engine's answer to `promptCacheKeySet` and what Settings
// is told. The key itself never leaves Main and the engine.
import { z } from "zod";

export const ORVLET_PROMPT_CACHE_KEY_FILE_NAME = "engine-prompt-cache-key.json";
/** 16 lowercase hexadecimal characters, random (never derived from the key). */
export const ORVLET_PROMPT_CACHE_KEY_ID_PATTERN = /^[0-9a-f]{16}$/u;

/** `{settings folder}/engine-prompt-cache-key.json`: the key encrypted with the OS credential store. */
export const orvletPromptCacheKeyFileSchema = z
  .object({
    schemaVersion: z.literal(1),
    keyId: z.string().regex(ORVLET_PROMPT_CACHE_KEY_ID_PATTERN),
    /** The base64 key encrypted with Electron safeStorage (macOS Keychain), base64. */
    sealedKey: z.string().min(1).max(4096),
  })
  .strict();
export type OrvletPromptCacheKeyFile = z.infer<typeof orvletPromptCacheKeyFileSchema>;

/** The engine's answer to `promptCacheKeySet` and its status field `promptCacheEncryption`. */
export const orvletEnginePromptCacheEncryptionSchema = z
  .object({
    required: z.boolean(),
    keyId: z.string().regex(ORVLET_PROMPT_CACHE_KEY_ID_PATTERN).nullable().optional(),
  })
  .strict();
export type OrvletEnginePromptCacheEncryption = z.infer<typeof orvletEnginePromptCacheEncryptionSchema>;

/** What Settings shows about encrypted prompt caches (never the key). */
export interface OrvletPromptCacheEncryptionStatus {
  /** The setting. */
  enabled: boolean;
  /** OS-backed credential encryption is available (macOS Keychain through safeStorage). */
  osEncryptionAvailable: boolean;
  /** Main holds a usable key. */
  keyAvailable: boolean;
  keyId: string | null;
  /** The key id the running engine holds, or null (no engine, or no key handed over yet). */
  engineKeyId: string | null;
  error?: string;
}

export const ORVLET_PROMPT_CACHE_KEY_UNAVAILABLE =
  "The key for encrypted prompt caches is not available, so prompt caches are kept in memory only.";
