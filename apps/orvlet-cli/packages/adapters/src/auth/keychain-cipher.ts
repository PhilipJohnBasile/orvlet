// OS-backed credential encryption for the standalone CLI (specs/mcp-oauth-storage.md): a random
// 256-bit key kept as a generic password in the macOS login Keychain encrypts records with
// AES-256-GCM. The key is created once, on the first write; nothing is derived from machine data.
// Without a Keychain (Linux, a locked or missing keychain) new writes fail closed.
import { execFile, spawn } from "node:child_process";
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  loadEncryptedFileKey,
  readCredentialPassphrase,
  resolveCredentialStoreBackend,
} from "@orvlet/shared/node/credential-key-file";
import { createOrvletCredentialCipher, type OrvletCredentialCipher } from "./credential-cipher.js";

const KEYCHAIN_VALUE_PREFIX = "enc:kc:v1:";
const KEYCHAIN_SERVICE = "Orvlet CLI credentials";
const KEYCHAIN_ACCOUNT = "credential-key-v1";
const SECURITY_TOOL = "/usr/bin/security";
const SECURITY_TIMEOUT_MS = 15_000;
/** `security` exit status when the item does not exist. */
const SECURITY_ITEM_NOT_FOUND = 44;
const KEY_BYTES = 32;
const IV_BYTES = 12;
const TAG_BYTES = 16;
/** Test seam, honored only with ORVLET_ENV=test: a folder that stands in for the Keychain. */
export const ORVLET_TEST_KEYCHAIN_DIR_ENV = "ORVLET_TEST_KEYCHAIN_DIR";

export const OS_CREDENTIAL_STORAGE_UNAVAILABLE_MESSAGE =
  "OS credential storage is unavailable. Unlock your login keychain and try again.";

/**
 * Where the key lives. Implementations must be OS-backed secret storage (or a test stand-in).
 * `create` never replaces an existing item (another process may have created it first); it
 * resolves either way and the caller reads the stored value back.
 */
export interface KeychainBackend {
  read(service: string, account: string): Promise<string | null>;
  create(service: string, account: string, secret: string): Promise<void>;
}

function unavailable(): Error {
  return new Error(OS_CREDENTIAL_STORAGE_UNAVAILABLE_MESSAGE);
}

/** The macOS login Keychain through /usr/bin/security; the secret never appears in argv. */
export function createMacKeychainBackend(): KeychainBackend {
  return {
    read: (service, account) =>
      new Promise((resolve, reject) => {
        execFile(
          SECURITY_TOOL,
          ["find-generic-password", "-s", service, "-a", account, "-w"],
          { timeout: SECURITY_TIMEOUT_MS },
          (error, stdout) => {
            if (!error) return resolve(stdout.trim() || null);
            const code = (error as { code?: unknown }).code;
            if (code === SECURITY_ITEM_NOT_FOUND) return resolve(null);
            reject(unavailable());
          },
        );
      }),
    create: (service, account, secret) =>
      new Promise((resolve, reject) => {
        if (!/^[A-Za-z0-9+/=]+$/u.test(secret)) return reject(new Error("The key must be base64."));
        // Interactive mode reads the command from stdin, so the key is not visible in `ps`.
        const child = spawn(SECURITY_TOOL, ["-i"], { stdio: ["pipe", "ignore", "ignore"] });
        const timer = setTimeout(() => child.kill("SIGKILL"), SECURITY_TIMEOUT_MS);
        child.once("error", () => {
          clearTimeout(timer);
          reject(unavailable());
        });
        // A non-zero status includes "already exists"; the caller's read-back decides.
        child.once("close", () => {
          clearTimeout(timer);
          resolve();
        });
        child.stdin.end(`add-generic-password -s "${service}" -a "${account}" -w "${secret}"\n`);
      }),
  };
}

/** Test stand-in: one file per item in a private folder (ORVLET_ENV=test only). */
export function createFolderKeychainBackend(folder: string): KeychainBackend {
  const itemPath = (service: string, account: string) =>
    join(folder, `${Buffer.from(`${service}\n${account}`).toString("base64url")}.key`);
  return {
    async read(service, account) {
      try {
        return (await readFile(itemPath(service, account), "utf8")).trim() || null;
      } catch (error) {
        if ((error as { code?: unknown }).code === "ENOENT") return null;
        throw unavailable();
      }
    },
    async create(service, account, secret) {
      await mkdir(folder, { recursive: true, mode: 0o700 });
      await writeFile(itemPath(service, account), secret, { mode: 0o600, flag: "wx" }).catch((error: unknown) => {
        if ((error as { code?: unknown }).code !== "EEXIST") throw unavailable();
      });
    },
  };
}

/** The Keychain of this platform, the test stand-in, or undefined (no OS store: fail closed). */
export function resolveKeychainBackend(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): KeychainBackend | undefined {
  const testFolder = env[ORVLET_TEST_KEYCHAIN_DIR_ENV]?.trim();
  if (env.ORVLET_ENV === "test" && testFolder) return createFolderKeychainBackend(testFolder);
  if (env.ORVLET_ENV === "test") {
    // Tests never reach the real Keychain, even by accident.
    return undefined;
  }
  return platform === "darwin" ? createMacKeychainBackend() : undefined;
}

/** The passphrase-wrapped key file as a key backend (specs/provider-credentials.md, row 1748). */
export function createEncryptedFileKeyBackend(env: Record<string, string | undefined> = process.env): KeychainBackend {
  return {
    async read() {
      const key = await loadEncryptedFileKey({ env, create: false });
      return key ? key.toString("base64") : null;
    },
    async create() {
      await loadEncryptedFileKey({ env, create: true });
    },
  };
}

/**
 * The key backend the `credentialStore` setting selects: `keychain` (OS store only),
 * `encrypted-file` (passphrase-wrapped file only) or `auto` (OS store, else the file when a
 * passphrase is supplied). The choice is read lazily; unavailable stores fail closed.
 */
export function resolveCredentialKeyBackend(
  env: Record<string, string | undefined> = process.env,
  platform: NodeJS.Platform = process.platform,
): KeychainBackend {
  const os = resolveKeychainBackend(env, platform);
  const file = createEncryptedFileKeyBackend(env);
  const osUsable = async (): Promise<boolean> => {
    if (!os) return false;
    try {
      await os.read(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
      return true;
    } catch {
      return false;
    }
  };
  const choose = async (): Promise<KeychainBackend> => {
    const backend = await resolveCredentialStoreBackend(env);
    if (backend === "encrypted-file") return file;
    if (backend === "keychain") {
      if (!os) throw unavailable();
      return os;
    }
    if (await osUsable()) return os!;
    if (await readCredentialPassphrase(env)) return file;
    throw unavailable();
  };
  return {
    async read(service, account) {
      return (await choose()).read(service, account);
    },
    async create(service, account, secret) {
      return (await choose()).create(service, account, secret);
    },
  };
}

export function isKeychainCredentialValue(value: string): boolean {
  return value.startsWith(KEYCHAIN_VALUE_PREFIX);
}

/**
 * Keychain-keyed cipher. Reads of older records (`enc:v1:`, plaintext) go through the legacy
 * read-only cipher; every new write uses the Keychain key.
 */
export function createKeychainCredentialCipher(options: {
  backend: KeychainBackend | undefined;
  env?: Record<string, string | undefined>;
}): OrvletCredentialCipher {
  const legacy = createOrvletCredentialCipher({ env: options.env ?? process.env });
  let cachedKey: Promise<Buffer | null> | undefined;

  const readKey = (): Promise<Buffer | null> => {
    cachedKey ??= (async () => {
      if (!options.backend) throw unavailable();
      const stored = await options.backend.read(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT);
      if (!stored) return null;
      const key = Buffer.from(stored, "base64");
      if (key.length !== KEY_BYTES) throw unavailable();
      return key;
    })();
    // A failed read is not cached: the keychain may be unlocked later.
    cachedKey.catch(() => {
      cachedKey = undefined;
    });
    return cachedKey;
  };

  const keyForWrite = async (): Promise<Buffer> => {
    const existing = await readKey();
    if (existing) return existing;
    if (!options.backend) throw unavailable();
    const created = randomBytes(KEY_BYTES);
    await options.backend.create(KEYCHAIN_SERVICE, KEYCHAIN_ACCOUNT, created.toString("base64"));
    // Read back: another process may have created the key at the same moment; use the stored one.
    cachedKey = undefined;
    const stored = await readKey();
    if (!stored) throw unavailable();
    return stored;
  };

  return {
    async encrypt(value) {
      const key = await keyForWrite();
      const iv = randomBytes(IV_BYTES);
      const cipher = createCipheriv("aes-256-gcm", key, iv);
      const body = Buffer.concat([cipher.update(value, "utf8"), cipher.final()]);
      const tag = cipher.getAuthTag();
      return `${KEYCHAIN_VALUE_PREFIX}${iv.toString("base64url")}.${tag.toString("base64url")}.${body.toString("base64url")}`;
    },
    async decrypt(value) {
      if (!isKeychainCredentialValue(value)) return legacy.decrypt(value);
      const parts = value.slice(KEYCHAIN_VALUE_PREFIX.length).split(".");
      const [ivRaw, tagRaw, bodyRaw] = parts;
      if (parts.length !== 3 || !ivRaw || !tagRaw || bodyRaw === undefined) {
        throw new Error("Credential decrypt failed: invalid ciphertext format");
      }
      const key = await readKey();
      if (!key) throw new Error("Credential decrypt failed: the keychain key is missing");
      const iv = Buffer.from(ivRaw, "base64url");
      const tag = Buffer.from(tagRaw, "base64url");
      if (iv.length !== IV_BYTES || tag.length !== TAG_BYTES) {
        throw new Error("Credential decrypt failed: invalid ciphertext format");
      }
      try {
        const decipher = createDecipheriv("aes-256-gcm", key, iv);
        decipher.setAuthTag(tag);
        return Buffer.concat([decipher.update(Buffer.from(bodyRaw, "base64url")), decipher.final()]).toString("utf8");
      } catch {
        throw new Error("Credential decrypt failed: key mismatch or corrupted ciphertext");
      }
    },
  };
}
