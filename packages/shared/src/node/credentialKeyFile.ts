/**
 * Credential store backend selection and the passphrase-wrapped key file (specs/provider-credentials.md,
 * "Credential store backend"). The file holds a random 256-bit key wrapped with a key derived from a
 * user passphrase (scrypt, AES-256-GCM). Nothing is derived from machine data; no passphrase means
 * the store is unavailable.
 */
import { createCipheriv, createDecipheriv, randomBytes, scryptSync } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "./privateFilePersistence.js";

export type CredentialStoreBackend = "keychain" | "encrypted-file" | "auto";

export const CREDENTIAL_STORE_ENV = "ORVLET_CREDENTIAL_STORE";
export const CREDENTIAL_PASSPHRASE_ENV = "ORVLET_CREDENTIAL_PASSPHRASE";
export const CREDENTIAL_PASSPHRASE_FILE_ENV = "ORVLET_CREDENTIAL_PASSPHRASE_FILE";
export const ENCRYPTED_FILE_RECORD_PREFIX = "ef1:";
export const ENCRYPTED_FILE_UNAVAILABLE_MESSAGE =
  "The encrypted credential file is unavailable. Set ORVLET_CREDENTIAL_PASSPHRASE (or ORVLET_CREDENTIAL_PASSPHRASE_FILE) to the passphrase that protects it.";

type Env = Record<string, string | undefined>;

const KEY_BYTES = 32;
const IV_BYTES = 12;
const SCRYPT = { N: 16384, r: 8, p: 1 } as const;

export function resolveCredentialDataDir(env: Env = process.env): string {
  const base = env.ORVLET_DATA_BASE_DIR?.trim() || env.HOME?.trim() || homedir();
  return join(base, ".orvlet", "v2");
}

export function credentialStoreConfigPath(env: Env = process.env): string {
  return join(resolveCredentialDataDir(env), "credential-store.json");
}

export function credentialKeyFilePath(env: Env = process.env): string {
  return join(resolveCredentialDataDir(env), "credential-key.enc.json");
}

export function parseCredentialStoreBackend(value: unknown): CredentialStoreBackend {
  return value === "keychain" || value === "encrypted-file" || value === "auto" ? value : "auto";
}

/** Environment overrides the config file; an absent or invalid value means `auto`. */
export async function resolveCredentialStoreBackend(env: Env = process.env): Promise<CredentialStoreBackend> {
  const fromEnv = env[CREDENTIAL_STORE_ENV]?.trim();
  if (fromEnv) return parseCredentialStoreBackend(fromEnv);
  try {
    const parsed = JSON.parse(await readFile(credentialStoreConfigPath(env), "utf8")) as { backend?: unknown };
    return parseCredentialStoreBackend(parsed?.backend);
  } catch {
    return "auto";
  }
}

export async function writeCredentialStoreBackend(backend: CredentialStoreBackend, env: Env = process.env): Promise<void> {
  const path = credentialStoreConfigPath(env);
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  await atomicWritePrivateTextFile(path, `${JSON.stringify({ backend }, null, 2)}\n`);
}

export async function readCredentialPassphrase(env: Env = process.env): Promise<string | undefined> {
  const direct = env[CREDENTIAL_PASSPHRASE_ENV];
  if (direct) return direct;
  const file = env[CREDENTIAL_PASSPHRASE_FILE_ENV]?.trim();
  if (!file) return undefined;
  try {
    return (await readFile(file, "utf8")).replace(/\r?\n$/u, "") || undefined;
  } catch {
    return undefined;
  }
}

interface KeyFile {
  version: 1;
  kdf: "scrypt";
  N: number;
  r: number;
  p: number;
  salt: string;
  iv: string;
  tag: string;
  wrapped: string;
}

function wrapKey(passphrase: string, key: Buffer): KeyFile {
  const salt = randomBytes(16);
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", scryptSync(passphrase, salt, KEY_BYTES, SCRYPT), iv);
  const wrapped = Buffer.concat([cipher.update(key), cipher.final()]);
  return {
    version: 1, kdf: "scrypt", ...SCRYPT,
    salt: salt.toString("base64"), iv: iv.toString("base64"),
    tag: cipher.getAuthTag().toString("base64"), wrapped: wrapped.toString("base64"),
  };
}

function unwrapKey(passphrase: string, file: KeyFile): Buffer {
  if (file.version !== 1 || file.kdf !== "scrypt") throw new Error(ENCRYPTED_FILE_UNAVAILABLE_MESSAGE);
  try {
    const decipher = createDecipheriv(
      "aes-256-gcm",
      scryptSync(passphrase, Buffer.from(file.salt, "base64"), KEY_BYTES, { N: file.N, r: file.r, p: file.p }),
      Buffer.from(file.iv, "base64"),
    );
    decipher.setAuthTag(Buffer.from(file.tag, "base64"));
    const key = Buffer.concat([decipher.update(Buffer.from(file.wrapped, "base64")), decipher.final()]);
    if (key.length !== KEY_BYTES) throw new Error("length");
    return key;
  } catch {
    // A wrong passphrase and a damaged file look alike; never echo native error text.
    throw new Error(ENCRYPTED_FILE_UNAVAILABLE_MESSAGE);
  }
}

async function readKeyFile(path: string): Promise<KeyFile | null> {
  try {
    return JSON.parse(await readFile(path, "utf8")) as KeyFile;
  } catch (error) {
    if ((error as { code?: unknown }).code === "ENOENT") return null;
    throw new Error(ENCRYPTED_FILE_UNAVAILABLE_MESSAGE);
  }
}

/**
 * The file's key. Reading never creates it; `create: true` makes a new random key (under the file lock,
 * so concurrent creators end with one key) when none exists.
 */
export async function loadEncryptedFileKey(options: {
  env?: Env;
  create: boolean;
}): Promise<Buffer | null> {
  const env = options.env ?? process.env;
  const passphrase = await readCredentialPassphrase(env);
  if (!passphrase) throw new Error(ENCRYPTED_FILE_UNAVAILABLE_MESSAGE);
  const path = credentialKeyFilePath(env);
  const existing = await readKeyFile(path);
  if (existing) return unwrapKey(passphrase, existing);
  if (!options.create) return null;
  await mkdir(dirname(path), { recursive: true, mode: 0o700 });
  return withFileLock(`${path}.lock`, async () => {
    const raced = await readKeyFile(path);
    if (raced) return unwrapKey(passphrase, raced);
    const key = randomBytes(KEY_BYTES);
    await atomicWritePrivateTextFile(path, `${JSON.stringify(wrapKey(passphrase, key))}\n`);
    return key;
  });
}

export function isEncryptedFileRecord(value: string): boolean {
  return value.startsWith(ENCRYPTED_FILE_RECORD_PREFIX);
}

export function sealWithKey(key: Buffer, plaintext: string): string {
  const iv = randomBytes(IV_BYTES);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const body = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
  return `${ENCRYPTED_FILE_RECORD_PREFIX}${iv.toString("base64url")}.${cipher.getAuthTag().toString("base64url")}.${body.toString("base64url")}`;
}

export function openWithKey(key: Buffer, record: string): string {
  const [ivRaw, tagRaw, bodyRaw, ...rest] = record.slice(ENCRYPTED_FILE_RECORD_PREFIX.length).split(".");
  if (!ivRaw || !tagRaw || bodyRaw === undefined || rest.length) throw new Error(ENCRYPTED_FILE_UNAVAILABLE_MESSAGE);
  try {
    const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(ivRaw, "base64url"));
    decipher.setAuthTag(Buffer.from(tagRaw, "base64url"));
    return Buffer.concat([decipher.update(Buffer.from(bodyRaw, "base64url")), decipher.final()]).toString("utf8");
  } catch {
    throw new Error(ENCRYPTED_FILE_UNAVAILABLE_MESSAGE);
  }
}
