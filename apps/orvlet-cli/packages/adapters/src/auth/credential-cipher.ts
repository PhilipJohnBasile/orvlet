import { createDecipheriv, createHash } from "node:crypto";
import { homedir, platform, userInfo } from "node:os";
import { PRE_RENAME_CREDENTIAL_FALLBACK_PREFIX } from "./pre-rename-credential-secret.js";

const ENCRYPTED_VALUE_PREFIX = "enc:v1:";
const CREDENTIAL_CIPHER_ALGORITHM = "aes-256-gcm";
const CREDENTIAL_CIPHER_IV_BYTES = 12;
const CREDENTIAL_CIPHER_AUTH_TAG_BYTES = 16;
const CREDENTIAL_SECRET_ENV_KEY = "ORVLET_CREDENTIAL_SECRET";

/**
 * An OS-backed cipher may be asynchronous (the macOS Keychain key, the Host's store); the shared
 * store awaits both operations (specs/mcp-oauth-storage.md).
 */
export interface OrvletCredentialCipher {
  decrypt(value: string): string | Promise<string>;
  encrypt(value: string): string | Promise<string>;
}

export interface OrvletCredentialCipherOptions {
  env?: Record<string, string | undefined>;
}

export function createOrvletCredentialCipher(
  options: OrvletCredentialCipherOptions = {},
): OrvletCredentialCipher {
  const env = options.env ?? process.env;

  return {
    decrypt(value: string): string {
      if (!isEncryptedOrvletCredentialValue(value)) {
        // Desktop OS ciphertext and future formats must never be used as OAuth tokens.
        if (value.startsWith("enc:")) {
          throw new Error("Credential decrypt failed: unsupported credential format. An OS-backed credential store is required.");
        }
        return value;
      }

      const payload = value.slice(ENCRYPTED_VALUE_PREFIX.length);
      const parts = payload.split(".");
      const [ivRaw, authTagRaw, cipherRaw] = parts;

      if (!ivRaw || !authTagRaw || !cipherRaw || parts.length !== 3) {
        throw new Error("Credential decrypt failed: invalid ciphertext format");
      }

      const iv = Buffer.from(ivRaw, "base64url");
      const authTag = Buffer.from(authTagRaw, "base64url");
      const cipherText = Buffer.from(cipherRaw, "base64url");

      if (iv.length !== CREDENTIAL_CIPHER_IV_BYTES) {
        throw new Error("Credential decrypt failed: invalid IV length");
      }
      if (authTag.length !== CREDENTIAL_CIPHER_AUTH_TAG_BYTES) {
        throw new Error("Credential decrypt failed: invalid auth tag length");
      }

      // Read-only recovery for historical records; never use these keys for a new write. The
      // authentication tag tells which candidate key wrote the record.
      let lastError: unknown;
      for (const secret of resolveCredentialSecrets(env)) {
        try {
          const decipher = createDecipheriv(CREDENTIAL_CIPHER_ALGORITHM, deriveCipherKey(secret), iv);
          decipher.setAuthTag(authTag);
          const plainText = Buffer.concat([decipher.update(cipherText), decipher.final()]);
          return plainText.toString("utf-8");
        } catch (error) {
          lastError = error;
        }
      }
      throw new Error("Credential decrypt failed: key mismatch or corrupted ciphertext", {
        cause: lastError,
      });
    },

    encrypt(_value: string): string {
      throw new Error("OS credential storage is unavailable. Configure an OS-backed credential store before saving credentials.");
    },
  };
}

export function isEncryptedOrvletCredentialValue(value: string): boolean {
  return value.startsWith(ENCRYPTED_VALUE_PREFIX);
}

function deriveCipherKey(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

/** Candidate secrets, current first: the configured secret, then the machine-derived keys. */
function resolveCredentialSecrets(env: Record<string, string | undefined>): string[] {
  const configuredSecret = env[CREDENTIAL_SECRET_ENV_KEY]?.trim();

  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    // Some packaged or sandboxed runtimes cannot resolve OS user info.
  }

  const machine = `${platform()}:${homedir()}:${username}`;
  return [
    ...(configuredSecret ? [configuredSecret] : []),
    `orvlet-credential-fallback:${machine}`,
    `${PRE_RENAME_CREDENTIAL_FALLBACK_PREFIX}:${machine}`,
  ];
}
