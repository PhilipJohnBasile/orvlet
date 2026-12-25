// Artifact and review encryption formats (specs/encrypted-storage.md, "Artifact and review
// encryption"): the sealed file envelope bound to its store and path, the escape for lookalike
// plaintext, the keyring kept in the credential store, the posture marker and the scoped cipher
// contract the stores use. Node only (AES-256-GCM from node:crypto).
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { z } from "zod";
import type { StorageKey } from "@orvlet/shared/storage-encryption";
import type { ArtifactEncryptionScopesSelection } from "./encryptedStorage.js";

export type ArtifactEncryptionScope = keyof ArtifactEncryptionScopesSelection;
export type ArtifactEncryptionScopes = ArtifactEncryptionScopesSelection;

export const ARTIFACT_KEYRING_CREDENTIAL = "storage:artifact-keys";
export {
  ARTIFACT_ENCRYPTION_MARKER_FILE, artifactEncryptionMarkerSchema,
  DEFAULT_ARTIFACT_ENCRYPTION_MARKER, markerEncryptsScope,
  type ArtifactEncryptionMarker,
} from "@orvlet/shared/artifact-encryption-policy";
export const ARTIFACT_FILE_MAGIC = Buffer.from("ORVART1\0", "latin1");
export const ARTIFACT_RAW_MAGIC = Buffer.from("ORVRAW1\0", "latin1");
/** Infix of the temporary sibling a sealed or converted file is written to before the rename. */
export const ARTIFACT_TEMP_INFIX = ".orvart-tmp-";

const IV_BYTES = 12;
const TAG_BYTES = 16;
const KEY_BYTES = 32;
const KEY_ID_BYTES = 8;
const HEADER_BYTES = ARTIFACT_FILE_MAGIC.length + KEY_ID_BYTES + IV_BYTES + TAG_BYTES;
const KEY_ID_PATTERN = /^[0-9a-f]{16}$/;
const RELATIVE_PATH_PATTERN = /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/;
const CORRUPT_SUFFIX_PATTERN = /\.corrupt-\d+$/;

const SCOPE_AAD: Record<ArtifactEncryptionScope, string> = {
  artifacts: "artifacts",
  reviewComments: "review-comments",
};

const LOCKED_MESSAGES: Record<ArtifactEncryptionScope, string> = {
  artifacts:
    "These artifacts are encrypted and the key is not available. Orvlet reads it from your macOS Keychain; if the Keychain item was removed or reset, they can't be read.",
  reviewComments:
    "These review comments are encrypted and the key is not available. Orvlet reads it from your macOS Keychain; if the Keychain item was removed or reset, they can't be read.",
};

export const ARTIFACT_WRITE_LOCKED_MESSAGE =
  "Artifact encryption is on, but its key is not available, so nothing was saved.";

/** A sealed artifact or review file whose key is missing or whose authentication failed. */
export class ArtifactStorageLockedError extends Error {
  readonly code = "artifact_storage_locked";
  constructor(message: string) {
    super(message);
    this.name = "ArtifactStorageLockedError";
  }
}

const DAMAGED_MESSAGES: Record<ArtifactEncryptionScope, string> = {
  artifacts:
    "An encrypted artifact file is damaged or incomplete, so it can't be read. The key is not the problem; the file was cut short or changed on disk.",
  reviewComments:
    "An encrypted review comment file is damaged or incomplete, so it can't be read. The key is not the problem; the file was cut short or changed on disk.",
};

/** A sealed file that is shorter than its header: damaged, not locked by a missing key. */
export function artifactDamagedError(scope: ArtifactEncryptionScope): ArtifactStorageLockedError {
  return new ArtifactStorageLockedError(DAMAGED_MESSAGES[scope]);
}

export function artifactLockedError(scope: ArtifactEncryptionScope): ArtifactStorageLockedError {
  return new ArtifactStorageLockedError(LOCKED_MESSAGES[scope]);
}

export function isArtifactStorageLockedError(error: unknown): error is ArtifactStorageLockedError {
  return error instanceof ArtifactStorageLockedError;
}

/** Store-relative paths only: no absolute paths, no `..`, no empty segments. */
export function assertArtifactRelativePath(relativePath: string): void {
  if (
    typeof relativePath !== "string" ||
    !RELATIVE_PATH_PATTERN.test(relativePath) ||
    relativePath.split("/").some((segment) => segment === "." || segment === "..")
  ) {
    throw new Error("Invalid artifact storage path");
  }
}

/**
 * Additional data of a file: its store and its path under the store root. A set-aside copy
 * (`.corrupt-<time>`) was renamed without being rewritten, so it keeps the original file's binding.
 */
export function artifactFileAad(scope: ArtifactEncryptionScope, relativePath: string): string {
  assertArtifactRelativePath(relativePath);
  return `orvlet:artifact:v1:${SCOPE_AAD[scope]}:${relativePath.replace(CORRUPT_SUFFIX_PATTERN, "")}`;
}

export type StoredArtifactFileKind = "sealed" | "escaped" | "plaintext";

export function storedArtifactFileKind(bytes: Uint8Array): StoredArtifactFileKind {
  const head = Buffer.from(bytes.buffer, bytes.byteOffset, Math.min(bytes.byteLength, ARTIFACT_FILE_MAGIC.length));
  if (head.equals(ARTIFACT_RAW_MAGIC)) return "escaped";
  if (head.equals(ARTIFACT_FILE_MAGIC)) return "sealed";
  return "plaintext";
}

export function sealedArtifactFileKeyId(bytes: Uint8Array): string | undefined {
  if (storedArtifactFileKind(bytes) !== "sealed" || bytes.byteLength < HEADER_BYTES) return undefined;
  const offset = ARTIFACT_FILE_MAGIC.length;
  return Buffer.from(bytes.subarray(offset, offset + KEY_ID_BYTES)).toString("hex");
}

/** The on-disk form of plaintext: unchanged unless it could be mistaken for an envelope. */
export function escapeArtifactPlaintext(plaintext: Uint8Array): Buffer {
  const bytes = Buffer.from(plaintext);
  return storedArtifactFileKind(bytes) === "plaintext" ? bytes : Buffer.concat([ARTIFACT_RAW_MAGIC, bytes]);
}

export function sealArtifactFile(key: StorageKey, aad: string, plaintext: Uint8Array): Buffer {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key.key, iv);
  cipher.setAAD(Buffer.from(aad, "utf8"));
  const body = Buffer.concat([cipher.update(plaintext), cipher.final()]);
  return Buffer.concat([ARTIFACT_FILE_MAGIC, Buffer.from(key.keyId, "hex"), iv, cipher.getAuthTag(), body]);
}

/** Opens a sealed file with its key; throws the scope's locked error for a wrong key or tampering. */
export function openSealedArtifactFile(
  scope: ArtifactEncryptionScope,
  key: StorageKey,
  aad: string,
  sealed: Uint8Array,
): Buffer {
  if (sealed.byteLength < HEADER_BYTES) throw artifactDamagedError(scope);
  if (sealedArtifactFileKeyId(sealed) !== key.keyId) throw artifactLockedError(scope);
  const bytes = Buffer.from(sealed);
  const offset = ARTIFACT_FILE_MAGIC.length + KEY_ID_BYTES;
  try {
    const decipher = createDecipheriv("aes-256-gcm", key.key, bytes.subarray(offset, offset + IV_BYTES));
    decipher.setAAD(Buffer.from(aad, "utf8"));
    decipher.setAuthTag(bytes.subarray(offset + IV_BYTES, offset + IV_BYTES + TAG_BYTES));
    return Buffer.concat([decipher.update(bytes.subarray(HEADER_BYTES)), decipher.final()]);
  } catch {
    throw new ArtifactStorageLockedError(
      scope === "artifacts"
        ? "This artifact data could not be decrypted with the key in your Keychain (wrong key or damaged data)."
        : "These review comments could not be decrypted with the key in your Keychain (wrong key or damaged data).",
    );
  }
}

/**
 * Plaintext of a stored file, by what it is on disk: plaintext as it is, an escaped file without its
 * prefix, a sealed file with its key (from `keyFor`) or not at all. Never returns ciphertext.
 */
export function openStoredArtifactFile(
  scope: ArtifactEncryptionScope,
  relativePath: string,
  stored: Uint8Array,
  keyFor: (keyId: string) => StorageKey | undefined,
): Buffer {
  switch (storedArtifactFileKind(stored)) {
    case "plaintext":
      return Buffer.from(stored);
    case "escaped":
      return Buffer.from(stored.subarray(ARTIFACT_RAW_MAGIC.length));
    case "sealed": {
      if (stored.byteLength < HEADER_BYTES) throw artifactDamagedError(scope);
      const keyId = sealedArtifactFileKeyId(stored);
      const key = keyId ? keyFor(keyId) : undefined;
      if (!key) throw artifactLockedError(scope);
      return openSealedArtifactFile(scope, key, artifactFileAad(scope, relativePath), stored);
    }
  }
}

// ── Scoped cipher (handed to one store; the key stays with its owner) ──

export interface ArtifactStorageCipher {
  readonly scope: ArtifactEncryptionScope;
  /** Whether a file written now in this scope is sealed (reads the marker on disk). */
  encryptsNow(): Promise<boolean>;
  /** Bytes to store at `relativePath` under the posture on disk now. */
  encode(relativePath: string, plaintext: Uint8Array): Promise<Buffer>;
  /** Plaintext of bytes read from `relativePath`; throws ArtifactStorageLockedError, never ciphertext. */
  decode(relativePath: string, stored: Uint8Array): Promise<Buffer>;
}

/** Stores without the encrypted-storage owner: plaintext writes, detection-first reads, sealed is locked. */
export function plaintextArtifactCipher(scope: ArtifactEncryptionScope): ArtifactStorageCipher {
  return {
    scope,
    encryptsNow: async () => false,
    encode: async (relativePath, plaintext) => {
      assertArtifactRelativePath(relativePath);
      return escapeArtifactPlaintext(plaintext);
    },
    decode: async (relativePath, stored) => openStoredArtifactFile(scope, relativePath, stored, () => undefined),
  };
}

// ── Keyring `storage:artifact-keys` ──

export interface ArtifactKeyringEntry extends StorageKey {
  createdAt: number;
}

const keyringSchema = z
  .object({
    schemaVersion: z.literal(1),
    keys: z
      .array(
        z
          .object({
            keyId: z.string().regex(KEY_ID_PATTERN),
            key: z.string().min(40),
            createdAt: z.number().int().nonnegative(),
          })
          .strict(),
      )
      .max(16),
  })
  .strict();

export function generateArtifactKey(now: number): ArtifactKeyringEntry {
  return { keyId: randomBytes(KEY_ID_BYTES).toString("hex"), key: randomBytes(KEY_BYTES), createdAt: now };
}

export function serializeArtifactKeyring(keys: readonly ArtifactKeyringEntry[]): string {
  return JSON.stringify({
    schemaVersion: 1,
    keys: keys.map((entry) => ({ keyId: entry.keyId, key: entry.key.toString("base64"), createdAt: entry.createdAt })),
  });
}

export function parseArtifactKeyring(value: string): ArtifactKeyringEntry[] {
  return keyringSchema.parse(JSON.parse(value)).keys.map((entry) => {
    const key = Buffer.from(entry.key, "base64");
    if (key.length !== KEY_BYTES) throw new Error("A stored artifact key has the wrong length.");
    return { keyId: entry.keyId, key, createdAt: entry.createdAt };
  });
}
