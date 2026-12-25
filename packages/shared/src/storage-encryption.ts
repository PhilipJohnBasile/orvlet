// Encrypted local storage envelopes (specs/encrypted-storage.md, "Formats"). Node only: AES-256-GCM
// with a random 12-byte IV and additional data that binds a value to its table, column and row.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";

/** Prefix of a sealed value (format 2: bound to table, column and row). */
export const STORAGE_VALUE_PREFIX = "orvenc2:";
/**
 * Format 1 (bound to table and column only) was written by unreleased development builds. It is not
 * read: such a value fails with {@link UnsupportedStorageFormatError}.
 */
export const LEGACY_STORAGE_VALUE_PREFIX = "orvenc1:";
/**
 * Prefix added to a plaintext value that could be mistaken for an envelope (it starts with
 * `orvenc`, in any letter case, or with this prefix itself). Removed exactly once when read.
 */
export const STORAGE_PLAINTEXT_ESCAPE = "orvraw:";
export const STORAGE_FILE_MAGIC = Buffer.from("ORVENC1\0", "latin1");
export const STORAGE_KEY_CREDENTIAL = "storage:transcript-key";
export const STORAGE_FILE_AAD = "orvlet:file";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;
const SEALED_VALUE_PATTERN = /^orvenc2:([0-9a-f]{16}):([A-Za-z0-9_-]{38,})$/;
const LEGACY_SEALED_VALUE_PATTERN = /^orvenc1:[0-9a-f]{16}:[A-Za-z0-9_-]{38,}$/;
const ENVELOPE_LOOKALIKE_PATTERN = /^orvenc/i;

export interface StorageKey {
  keyId: string;
  key: Buffer;
}

export const ENCRYPTED_STORAGE_LOCKED_MESSAGE =
  "This task is encrypted and the encryption key is not available. Orvlet reads it from your macOS Keychain; if the Keychain item was removed or reset, the task can't be read.";

/** An encrypted value whose key is missing, or whose authentication failed. Never a plaintext fallback. */
export class EncryptedStorageLockedError extends Error {
  readonly code = "encrypted_storage_locked";
  constructor(message = ENCRYPTED_STORAGE_LOCKED_MESSAGE) {
    super(message);
    this.name = "EncryptedStorageLockedError";
  }
}

export const UNSUPPORTED_STORAGE_FORMAT_MESSAGE =
  "This task was encrypted by a development build of Orvlet in a format that is no longer supported, so it can't be read. Delete the task to remove it.";

/** A format 1 (`orvenc1:`) value. It is locked like a missing key: never shown, never guessed. */
export class UnsupportedStorageFormatError extends EncryptedStorageLockedError {
  constructor() {
    super(UNSUPPORTED_STORAGE_FORMAT_MESSAGE);
    this.name = "UnsupportedStorageFormatError";
  }
}

export function generateStorageKey(): StorageKey {
  return { keyId: randomBytes(8).toString("hex"), key: randomBytes(KEY_BYTES) };
}

/** The credential-store form of the key: `{ keyId, key }` with the key in base64. */
export function serializeStorageKey(key: StorageKey): string {
  return JSON.stringify({ keyId: key.keyId, key: key.key.toString("base64") });
}

export function parseStorageKey(value: string): StorageKey {
  const parsed = z
    .object({ keyId: z.string().regex(KEY_ID_PATTERN), key: z.string().min(40) })
    .strict()
    .parse(JSON.parse(value));
  const key = Buffer.from(parsed.key, "base64");
  if (key.length !== KEY_BYTES) throw new Error("The stored encryption key has the wrong length.");
  return { keyId: parsed.keyId, key };
}

/**
 * Additional authenticated data of a content value: its table, its column and the identity of its
 * row (the primary key, or for the task index the task id), so a sealed value cannot be moved to
 * another column, another row or another task.
 */
export function storageAad(table: string, column: string, rowKey: readonly (string | number)[]): string {
  if (rowKey.length === 0) throw new Error("A storage row key is required.");
  return `orvlet:v2:${table}.${column}:${JSON.stringify(rowKey.map((part) => String(part)))}`;
}

export function isSealedStorageValue(value: unknown): value is string {
  return typeof value === "string" && value.startsWith(STORAGE_VALUE_PREFIX) && SEALED_VALUE_PATTERN.test(value);
}

export function sealedStorageValueKeyId(value: string): string | undefined {
  return SEALED_VALUE_PATTERN.exec(value)?.[1];
}

/**
 * What a stored content value is, by its form on disk (detection first):
 * - `sealed`: a format 2 envelope;
 * - `legacy`: a format 1 envelope (unsupported);
 * - `escaped`: plaintext stored with {@link STORAGE_PLAINTEXT_ESCAPE};
 * - `plaintext`: anything else.
 */
export type StoredValueKind = "sealed" | "legacy" | "escaped" | "plaintext";

export function storedValueKind(value: string): StoredValueKind {
  if (value.startsWith(STORAGE_PLAINTEXT_ESCAPE)) return "escaped";
  if (value.startsWith(STORAGE_VALUE_PREFIX) && SEALED_VALUE_PATTERN.test(value)) return "sealed";
  if (value.startsWith(LEGACY_STORAGE_VALUE_PREFIX) && LEGACY_SEALED_VALUE_PATTERN.test(value)) return "legacy";
  return "plaintext";
}

/**
 * The on-disk form of a plaintext value in plaintext mode: unchanged, unless it could be mistaken for
 * an envelope or for an escaped value, in which case it gets the escape prefix.
 */
export function escapeStoragePlaintext(value: string): string {
  return ENVELOPE_LOOKALIKE_PATTERN.test(value) || value.startsWith(STORAGE_PLAINTEXT_ESCAPE)
    ? `${STORAGE_PLAINTEXT_ESCAPE}${value}`
    : value;
}

/**
 * Reads a stored content value: plaintext as it is, an escaped value without its prefix, a sealed
 * value with its key (from `keyFor`) or not at all. Never returns ciphertext.
 */
export function openStoredValue(
  value: string,
  aad: string,
  keyFor: (keyId: string) => StorageKey | undefined,
): string {
  switch (storedValueKind(value)) {
    case "plaintext":
      return value;
    case "escaped":
      return value.slice(STORAGE_PLAINTEXT_ESCAPE.length);
    case "legacy":
      throw new UnsupportedStorageFormatError();
    case "sealed": {
      const keyId = sealedStorageValueKeyId(value);
      const key = keyId ? keyFor(keyId) : undefined;
      if (!key) throw new EncryptedStorageLockedError();
      return openStorageValue(key, aad, value);
    }
  }
}

export function sealStorageValue(key: StorageKey, aad: string, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  const packed = Buffer.concat([iv, cipher.getAuthTag(), body]).toString("base64url");
  return `${STORAGE_VALUE_PREFIX}${key.keyId}:${packed}`;
}

/** Opens a sealed value; throws EncryptedStorageLockedError for a wrong key or tampered data. */
export function openStorageValue(key: StorageKey, aad: string, sealed: string): string {
  const match = SEALED_VALUE_PATTERN.exec(sealed);
  if (!match || match[1] !== key.keyId) throw new EncryptedStorageLockedError();
  const packed = Buffer.from(match[2]!, "base64url");
  if (packed.length < IV_BYTES + TAG_BYTES) throw new EncryptedStorageLockedError();
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, packed.subarray(0, IV_BYTES));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(packed.subarray(IV_BYTES, IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(packed.subarray(IV_BYTES + TAG_BYTES)), decipher.final()]).toString("utf8");
  } catch {
    throw new EncryptedStorageLockedError(
      "This task's encrypted data could not be decrypted with the key in your Keychain (wrong key or damaged data).",
    );
  }
}

export function isSealedStorageFile(bytes: Uint8Array): boolean {
  return bytes.length >= STORAGE_FILE_MAGIC.length + 8 + IV_BYTES + TAG_BYTES &&
    Buffer.from(bytes.subarray(0, STORAGE_FILE_MAGIC.length)).equals(STORAGE_FILE_MAGIC);
}

export function sealedStorageFileKeyId(bytes: Uint8Array): string | undefined {
  if (!isSealedStorageFile(bytes)) return undefined;
  const offset = STORAGE_FILE_MAGIC.length;
  return Buffer.from(bytes.subarray(offset, offset + 8)).toString("hex");
}

export function sealStorageFile(key: StorageKey, plaintext: Uint8Array): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.key, iv);
  cipher.setAAD(Buffer.from(STORAGE_FILE_AAD, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([STORAGE_FILE_MAGIC, Buffer.from(key.keyId, "hex"), iv, cipher.getAuthTag(), body]);
}

export function openStorageFile(key: StorageKey, sealed: Uint8Array): Buffer {
  if (sealedStorageFileKeyId(sealed) !== key.keyId) throw new EncryptedStorageLockedError();
  const offset = STORAGE_FILE_MAGIC.length + 8;
  const bytes = Buffer.from(sealed);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, bytes.subarray(offset, offset + IV_BYTES));
    decipher.setAAD(Buffer.from(STORAGE_FILE_AAD, "utf8"));
    decipher.setAuthTag(bytes.subarray(offset + IV_BYTES, offset + IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(bytes.subarray(offset + IV_BYTES + TAG_BYTES)), decipher.final()]);
  } catch {
    throw new EncryptedStorageLockedError(
      "An encrypted attachment could not be decrypted with the key in your Keychain (wrong key or damaged data).",
    );
  }
}

// ── Posture marker `v2/storage-encryption.json` (plaintext by design; holds no secret) ──

export const STORAGE_ENCRYPTION_MARKER_FILE = "storage-encryption.json";

export const storageEncryptionMarkerSchema = z.object({
  schemaVersion: z.literal(1),
  mode: z.enum(["plaintext", "encrypted"]),
  encryptTitles: z.boolean(),
  keyId: z.string().regex(KEY_ID_PATTERN).optional(),
  conversion: z
    .object({
      direction: z.enum(["encrypt", "decrypt"]),
      startedAt: z.number().int().nonnegative(),
      lastError: z.string().max(2_000).optional(),
    })
    .optional(),
  updatedAt: z.number().int().nonnegative(),
});
export type StorageEncryptionMarker = z.infer<typeof storageEncryptionMarkerSchema>;

export const DEFAULT_STORAGE_ENCRYPTION_MARKER: StorageEncryptionMarker = {
  schemaVersion: 1,
  mode: "plaintext",
  encryptTitles: false,
  updatedAt: 0,
};

/** Database guard values (`local_setting` in the session store, `task_storage_setting` in the task index). */
export type StorageGuardMode = "plaintext" | "encrypted";
export const STORAGE_GUARD_SCOPE = { scope: "storage", scopeId: "global", namespace: "encryption" } as const;
export const STORAGE_GUARD_ABORT_MESSAGE = "orvlet_encrypted_storage_requires_sealed_content";

/**
 * A content column the storage guard covers; `titles` columns follow the titles guard. `rowKey`
 * names the columns whose values identify the row in the additional data (see `storageAad`).
 */
export interface SealedColumn {
  readonly table: string;
  readonly column: string;
  readonly rowKey: readonly string[];
  readonly titles?: true;
}

/** The session store's content columns, in conversion order (specs/encrypted-storage.md). */
export const SESSION_STORE_SEALED_COLUMNS: readonly SealedColumn[] = [
  { table: "message", column: "data", rowKey: ["id"] },
  { table: "part", column: "data", rowKey: ["id"] },
  { table: "session_entry", column: "data", rowKey: ["id"] },
  { table: "input_history", column: "text", rowKey: ["id"] },
  { table: "input_history", column: "attachments", rowKey: ["id"] },
  { table: "session_input", column: "payload", rowKey: ["id"] },
  { table: "todo", column: "content", rowKey: ["session_id", "position"] },
  { table: "session", column: "title", rowKey: ["id"], titles: true },
];

/** The task index binds its sealed columns to the task id (stable when a workspace key is rewritten). */
export const TASK_INDEX_ROW_KEY = ["task_id"] as const;

// ── `interaction/requestStorageKey` (agent → its own Host, over the private stdio pipe) ──

export const storageKeyRequestParamsSchema = z.strictObject({
  requestId: z.string().min(1).max(200),
  keyId: z.string().regex(KEY_ID_PATTERN),
});
export type StorageKeyRequestParams = z.infer<typeof storageKeyRequestParamsSchema>;

export const storageKeyResponseSchema = z.discriminatedUnion("ok", [
  z.strictObject({ ok: z.literal(true), keyId: z.string().regex(KEY_ID_PATTERN), key: z.string().min(40) }),
  z.strictObject({ ok: z.literal(false), errorMessage: z.string() }),
]);
export type StorageKeyResponse = z.infer<typeof storageKeyResponseSchema>;
