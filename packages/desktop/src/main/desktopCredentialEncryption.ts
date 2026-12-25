import { decodeCanonicalBase64, SECURE_ENCLAVE_WRAP_ENV, type createDesktopSecureEnclave } from "./desktopSecureEnclave.js";
import type { CredentialEncryptionPort } from "@orvlet/services/node";
import {
  ENCRYPTED_FILE_UNAVAILABLE_MESSAGE,
  isEncryptedFileRecord,
  loadEncryptedFileKey,
  openWithKey,
  readCredentialPassphrase,
  resolveCredentialStoreBackend,
  sealWithKey,
} from "@orvlet/shared/node/credential-key-file";

interface NativeSafeStorage {
  isEncryptionAvailable(): boolean;
  /** Linux only: the keyring Chromium selected (`gnome_libsecret`, `kwallet6`, `basic_text`, ...). */
  getSelectedStorageBackend?(): string;
  encryptString(value: string): Buffer;
  decryptString(value: Buffer): string;
}

const HARDWARE_ENVELOPE_PREFIX = "secure-enclave:v1:";
const UNAVAILABLE = "OS credential storage is unavailable.";

// Without a keyring, Chromium on Linux encrypts with a fixed, public key (`basic_text`) yet still
// reports encryption as available. That is obfuscation, not OS-backed secret storage, so it counts
// as unavailable (specs/standalone-desktop.md).
const LINUX_NON_OS_BACKENDS = new Set(["basic_text", "unknown"]);

/** True only when secrets are protected by the operating system's credential store. */
export function isOsBackedEncryptionAvailable(
  safeStorage: Pick<NativeSafeStorage, "isEncryptionAvailable" | "getSelectedStorageBackend">,
  platform: NodeJS.Platform = process.platform,
): boolean {
  if (!safeStorage.isEncryptionAvailable()) return false;
  if (platform !== "linux") return true;
  const backend = safeStorage.getSelectedStorageBackend?.();
  return typeof backend === "string" && !LINUX_NON_OS_BACKENDS.has(backend);
}

/** The installed Electron API is synchronous; the private Host port remains asynchronous. */
export function createDesktopCredentialEncryption(options: {
  whenReady(): Promise<unknown>;
  safeStorage: NativeSafeStorage;
  platform?: NodeJS.Platform;
  /** Environment for the credential store backend choice (specs/provider-credentials.md); default process.env. */
  env?: Record<string, string | undefined>;
  /** Local provider credentials may opt into a second wrapper without changing the OS backend. */
  hardware?: Pick<ReturnType<typeof createDesktopSecureEnclave>, "wrap" | "unwrap">;
}): CredentialEncryptionPort {
  const env = options.env ?? process.env;
  const wrapNewRecords = options.hardware && env[SECURE_ENCLAVE_WRAP_ENV] === "1";
  const osAvailable = async (): Promise<boolean> => {
    await options.whenReady();
    return isOsBackedEncryptionAvailable(options.safeStorage, options.platform);
  };
  const requireAvailable = async () => {
    if (!(await osAvailable())) throw new Error(UNAVAILABLE);
  };
  const fileKey = async (create: boolean) => {
    const key = await loadEncryptedFileKey({ env, create });
    if (!key) throw new Error(ENCRYPTED_FILE_UNAVAILABLE_MESSAGE);
    return key;
  };
  return {
    async encrypt(plaintext) {
      const backend = await resolveCredentialStoreBackend(env);
      // `auto` uses the OS store and falls back to the encrypted file only when the OS store is
      // unavailable and a passphrase was supplied; `keychain` never falls back.
      const useFile =
        backend === "encrypted-file" ||
        (backend === "auto" && !(await osAvailable()) && Boolean(await readCredentialPassphrase(env)));
      if (useFile) return sealWithKey(await fileKey(true), plaintext);
      await requireAvailable();
      try {
        const stored = options.safeStorage.encryptString(plaintext);
        if (!wrapNewRecords || !options.hardware) return stored.toString("base64");
        return HARDWARE_ENVELOPE_PREFIX + (await options.hardware.wrap(stored)).toString("base64");
      } catch {
        // Native error text must never propagate credential material into diagnostics.
        throw new Error(UNAVAILABLE);
      }
    },
    async decrypt(ciphertext) {
      if (isEncryptedFileRecord(ciphertext)) return openWithKey(await fileKey(false), ciphertext);
      await requireAvailable();
      const wrapped = ciphertext.startsWith(HARDWARE_ENVELOPE_PREFIX);
      const bytes = decodeCanonicalBase64(wrapped ? ciphertext.slice(HARDWARE_ENVELOPE_PREFIX.length) : ciphertext);
      if (!bytes || (wrapped && !options.hardware)) throw new Error(UNAVAILABLE);
      try {
        const stored = wrapped && options.hardware ? await options.hardware.unwrap(bytes) : bytes;
        return options.safeStorage.decryptString(stored);
      } catch {
        throw new Error(UNAVAILABLE);
      }
    },
  };
}
