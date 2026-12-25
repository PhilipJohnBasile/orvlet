import { createDecipheriv, createHash } from "node:crypto";
import { homedir, platform, userInfo } from "node:os";
import { CREDENTIAL_DECRYPT_ERROR_CODE, CREDENTIAL_DECRYPT_ERROR_PREFIX } from "@orvlet/shared";
import {
  OS_CREDENTIAL_STORAGE_UNAVAILABLE,
  type CredentialEncryptionPort,
} from "../credentialEncryption.js";
import { PRE_RENAME_CREDENTIAL_FALLBACK_PREFIX } from "./preRenameCredentialSecret.js";

const ENCRYPTED_VALUE_PREFIX = "enc:v1:";
const OS_ENCRYPTED_VALUE_PREFIX = "enc:os:v1:";
const CREDENTIAL_CIPHER_ALGORITHM = "aes-256-gcm";
const CREDENTIAL_CIPHER_IV_BYTES = 12;
const CREDENTIAL_CIPHER_AUTH_TAG_BYTES = 16;
const CREDENTIAL_SECRET_ENV_KEY = "ORVLET_CREDENTIAL_SECRET";

export interface CredentialCipherProvider {
  encrypt(value: string): string | Promise<string>;
  decrypt(value: string): string | Promise<string>;
  needsMigration?(value: string): boolean;
}

interface CredentialCipherProviderOptions {
  env?: NodeJS.ProcessEnv;
  encryption?: CredentialEncryptionPort;
}

function deriveCipherKey(secret: string): Buffer {
  return createHash("sha256").update(secret).digest();
}

// Read-only compatibility for the old cipher. Never use these keys for a new write. Candidates, current
// first: the configured secret, then the machine-derived keys (current and pre-rename prefix).
function legacyCredentialSecrets(env: NodeJS.ProcessEnv): string[] {
  const configuredSecret = env[CREDENTIAL_SECRET_ENV_KEY];

  let username = "unknown";
  try {
    username = userInfo().username;
  } catch {
    // Some operating environments cannot resolve the system user; use a fixed placeholder.
  }

  const machine = `${platform()}:${homedir()}:${username}`;
  return [
    ...(configuredSecret ? [configuredSecret] : []),
    `orvlet-credential-fallback:${machine}`,
    `${PRE_RENAME_CREDENTIAL_FALLBACK_PREFIX}:${machine}`,
  ];
}

function base64urlToBuffer(raw: string): Buffer {
  return Buffer.from(raw, "base64url");
}

function createCredentialDecryptError(
  reason: string,
): Error & { code: typeof CREDENTIAL_DECRYPT_ERROR_CODE } {
  return Object.assign(new Error(`${CREDENTIAL_DECRYPT_ERROR_PREFIX}${reason}`), {
    code: CREDENTIAL_DECRYPT_ERROR_CODE,
  });
}

export function createCredentialCipherProvider(
  options: CredentialCipherProviderOptions = {},
): CredentialCipherProvider {
  const env = options.env ?? process.env;
  const requireEncryption = (): CredentialEncryptionPort => {
    if (!options.encryption) throw new Error(OS_CREDENTIAL_STORAGE_UNAVAILABLE);
    return options.encryption;
  };

  return {
    async encrypt(value: string): Promise<string> {
      return OS_ENCRYPTED_VALUE_PREFIX + (await requireEncryption().encrypt(value));
    },

    needsMigration(value: string): boolean {
      return !value.startsWith(OS_ENCRYPTED_VALUE_PREFIX);
    },

    async decrypt(value: string): Promise<string> {
      const encryption = requireEncryption();
      if (value.startsWith(OS_ENCRYPTED_VALUE_PREFIX)) {
        return encryption.decrypt(value.slice(OS_ENCRYPTED_VALUE_PREFIX.length));
      }
      if (!value.startsWith(ENCRYPTED_VALUE_PREFIX)) {
        if (value.startsWith("enc:")) throw createCredentialDecryptError("Unknown credential format");
        return value;
      }

      const payload = value.slice(ENCRYPTED_VALUE_PREFIX.length);
      const parts = payload.split(".");
      const [ivRaw, authTagRaw, cipherRaw] = parts;

      if (!ivRaw || !authTagRaw || !cipherRaw || parts.length !== 3) {
        throw createCredentialDecryptError("Invalid legacy credential format");
      }

      const iv = base64urlToBuffer(ivRaw);
      const authTag = base64urlToBuffer(authTagRaw);
      const cipherText = base64urlToBuffer(cipherRaw);

      if (iv.length !== CREDENTIAL_CIPHER_IV_BYTES) {
        throw createCredentialDecryptError("Invalid legacy credential IV");
      }

      if (authTag.length !== CREDENTIAL_CIPHER_AUTH_TAG_BYTES) {
        throw createCredentialDecryptError("Invalid legacy credential authentication tag");
      }

      // The authentication tag tells which candidate key wrote the record. A successful legacy read is
      // re-encrypted with OS storage by the caller (needsMigration is true for every `enc:v1:` value).
      for (const secret of legacyCredentialSecrets(env)) {
        try {
          const decipher = createDecipheriv(CREDENTIAL_CIPHER_ALGORITHM, deriveCipherKey(secret), iv);
          decipher.setAuthTag(authTag);
          const plainText = Buffer.concat([decipher.update(cipherText), decipher.final()]);
          return plainText.toString("utf-8");
        } catch {
          // Try the next candidate key.
        }
      }
      throw createCredentialDecryptError("The key does not match or the text has been damaged");
    },
  };
}
