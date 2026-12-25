import { atomicWritePrivateTextFile, backupCorruptFile, withFileLock } from "@orvlet/shared/node";
import { existsSync, readFileSync } from "node:fs";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { createOrvletCredentialCipher, type OrvletCredentialCipher } from "./credential-cipher.js";

const ORVLET_DATA_BASE_DIR_ENV_KEY = "ORVLET_DATA_BASE_DIR";

const credentialChangeListeners = new Map<string, Set<() => void | Promise<void>>>();

export interface SharedOrvletCredentialStoreOptions {
  baseDir?: string;
  cipher?: OrvletCredentialCipher;
  /**
   * Read a record this cipher cannot decrypt (another store's format, a lost key) as absent
   * instead of failing, so the caller signs in again (specs/mcp-oauth-storage.md). Guarded deletes
   * treat such a record as not matching.
   */
  unreadableAsMissing?: boolean;
  env?: Record<string, string | undefined>;
  filePath?: string;
}

export interface SharedOrvletCredentialStore {
  readonly filePath: string;

  delete(key: string): Promise<void>;
  deleteIfValue(key: string, expectedValue: string): Promise<boolean>;
  deleteIfValues(
    expectedValues: Readonly<Record<string, string>>,
  ): Promise<Record<string, boolean>>;
  deleteManyIfValue(
    guardKey: string,
    expectedGuardValue: string,
    keysToDelete: readonly string[],
  ): Promise<boolean>;
  load(key: string): Promise<string | null>;
  loadMany(keys: readonly string[]): Promise<Record<string, string | null>>;
  onDidChange?(listener: () => void | Promise<void>): () => void;
  save(key: string, value: string): Promise<void>;
  saveMany(entries: Readonly<Record<string, string>>): Promise<void>;
  saveReplacing(key: string, value: string, replacedKeys: readonly string[]): Promise<void>;
}

export function createSharedOrvletCredentialStore(
  options: SharedOrvletCredentialStoreOptions = {},
): SharedOrvletCredentialStore {
  const env = options.env ?? process.env;
  const filePath = resolveSharedOrvletCredentialsPath(options);
  const cipher = options.cipher ?? createOrvletCredentialCipher({ env });
  const decrypt = async (value: string): Promise<string | null> => {
    try {
      return await cipher.decrypt(value);
    } catch (error) {
      if (options.unreadableAsMissing) return null;
      throw error;
    }
  };
  const encrypt = async (value: string): Promise<string> => await cipher.encrypt(value);

  return {
    filePath,

    async delete(key: string): Promise<void> {
      const validatedKey = validateCredentialKey(key);
      await mutateRawCredentialRecord(filePath, (rawCredentials) => {
        delete rawCredentials[validatedKey];
      });
    },

    async deleteIfValue(key: string, expectedValue: string): Promise<boolean> {
      const validatedKey = validateCredentialKey(key);
      const validatedExpectedValue = validateCredentialValue(expectedValue);
      let deleted = false;
      await mutateRawCredentialRecord(filePath, async (rawCredentials) => {
        const encryptedValue = rawCredentials[validatedKey];
        if (
          encryptedValue === undefined ||
          (await decrypt(encryptedValue)) !== validatedExpectedValue
        ) {
          return;
        }
        delete rawCredentials[validatedKey];
        deleted = true;
      });
      return deleted;
    },

    async deleteIfValues(
      expectedValues: Readonly<Record<string, string>>,
    ): Promise<Record<string, boolean>> {
      const validatedEntries = Object.entries(expectedValues).map(
        ([key, value]) => [validateCredentialKey(key), validateCredentialValue(value)] as const,
      );
      if (validatedEntries.length === 0) return {};
      const deleted: Record<string, boolean> = {};
      await mutateRawCredentialRecord(filePath, async (rawCredentials) => {
        for (const [key, expectedValue] of validatedEntries) {
          const encryptedValue = rawCredentials[key];
          const matches =
            encryptedValue !== undefined && (await decrypt(encryptedValue)) === expectedValue;
          deleted[key] = matches;
          if (matches) delete rawCredentials[key];
        }
      });
      return deleted;
    },

    /**
     * Delete every key in `keysToDelete` only if `guardKey` still matches the expected value.
     *
     * `deleteIfValues` compares and deletes each key independently, so it can remove a legacy
     * mirror even when the canonical credential no longer matches. This shared guard keeps
     * stale OAuth transactions from deleting a newer credential or only part of its mirror.
     */
    async deleteManyIfValue(
      guardKey: string,
      expectedGuardValue: string,
      keysToDelete: readonly string[],
    ): Promise<boolean> {
      const validatedGuardKey = validateCredentialKey(guardKey);
      const validatedExpectedValue = validateCredentialValue(expectedGuardValue);
      const validatedKeys = keysToDelete.map(validateCredentialKey);
      let deleted = false;
      await mutateRawCredentialRecord(filePath, async (rawCredentials) => {
        const encryptedGuard = rawCredentials[validatedGuardKey];
        if (
          encryptedGuard === undefined ||
          (await decrypt(encryptedGuard)) !== validatedExpectedValue
        ) {
          return;
        }
        for (const key of validatedKeys) delete rawCredentials[key];
        deleted = true;
      });
      return deleted;
    },

    async load(key: string): Promise<string | null> {
      const rawCredentials = await readRawCredentialRecord(filePath);
      const rawValue = rawCredentials[validateCredentialKey(key)];
      if (rawValue === undefined) {
        return null;
      }
      return await decrypt(rawValue);
    },

    async loadMany(keys: readonly string[]): Promise<Record<string, string | null>> {
      const validatedKeys = keys.map(validateCredentialKey);
      const rawCredentials = await readRawCredentialRecord(filePath);
      const entries: Array<[string, string | null]> = [];
      for (const key of validatedKeys) {
        const rawValue = rawCredentials[key];
        entries.push([key, rawValue === undefined ? null : await decrypt(rawValue)]);
      }
      return Object.fromEntries(entries);
    },

    onDidChange(listener: () => void | Promise<void>): () => void {
      let listeners = credentialChangeListeners.get(filePath);
      if (!listeners) {
        listeners = new Set();
        credentialChangeListeners.set(filePath, listeners);
      }
      listeners.add(listener);
      return () => {
        listeners?.delete(listener);
        if (listeners?.size === 0) credentialChangeListeners.delete(filePath);
      };
    },

    async save(key: string, value: string): Promise<void> {
      const validatedKey = validateCredentialKey(key);
      const encryptedValue = await encrypt(validateCredentialValue(value));
      await mutateRawCredentialRecord(filePath, (rawCredentials) => {
        rawCredentials[validatedKey] = encryptedValue;
      });
    },

    async saveMany(entries: Readonly<Record<string, string>>): Promise<void> {
      const encryptedEntries: Array<readonly [string, string]> = [];
      for (const [key, value] of Object.entries(entries)) {
        encryptedEntries.push([validateCredentialKey(key), await encrypt(validateCredentialValue(value))]);
      }
      await mutateRawCredentialRecord(filePath, (rawCredentials) => {
        for (const [key, encryptedValue] of encryptedEntries) {
          rawCredentials[key] = encryptedValue;
        }
      });
    },

    async saveReplacing(
      key: string,
      value: string,
      replacedKeys: readonly string[],
    ): Promise<void> {
      const validatedKey = validateCredentialKey(key);
      const encryptedValue = await encrypt(validateCredentialValue(value));
      const validatedReplacedKeys = replacedKeys.map(validateCredentialKey);
      await mutateRawCredentialRecord(filePath, (rawCredentials) => {
        rawCredentials[validatedKey] = encryptedValue;
        for (const replacedKey of validatedReplacedKeys) {
          if (replacedKey !== validatedKey) delete rawCredentials[replacedKey];
        }
      });
    },
  };
}

export function loadSharedOrvletCredentialSync(
  key: string,
  options: SharedOrvletCredentialStoreOptions = {},
): string | undefined {
  const filePath = resolveSharedOrvletCredentialsPath(options);
  if (!existsSync(filePath)) {
    return undefined;
  }

  try {
    const raw = readFileSync(filePath, "utf-8");
    const parsed = JSON.parse(raw);
    const record = parseCredentialRecord(parsed);
    const rawValue = record[validateCredentialKey(key)];
    if (rawValue === undefined) {
      return undefined;
    }
    const cipher = options.cipher ?? createOrvletCredentialCipher({ env: options.env });
    const decrypted = cipher.decrypt(rawValue);
    // An asynchronous (OS-backed) cipher cannot answer a synchronous read.
    if (typeof decrypted !== "string") return undefined;
    return decrypted.trim().length > 0 ? decrypted : undefined;
  } catch {
    return undefined;
  }
}

export function resolveSharedOrvletCredentialsPath(
  options: SharedOrvletCredentialStoreOptions = {},
): string {
  if (options.filePath) {
    return resolveUserPath(options.filePath);
  }

  const env = options.env ?? process.env;
  const baseDir = options.baseDir ?? env[ORVLET_DATA_BASE_DIR_ENV_KEY] ?? homedir();
  return join(resolveUserPath(baseDir), ".orvlet", "v2", "credentials.json");
}

async function readRawCredentialRecord(filePath: string): Promise<Record<string, string>> {
  let raw: string;
  try {
    raw = await readFile(filePath, "utf-8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") {
      return {};
    }
    throw new Error(`Unable to read shared Orvlet credentials: ${filePath}`, { cause: error });
  }

  try {
    return parseCredentialRecord(JSON.parse(raw));
  } catch (error) {
    // If the damaged evidence file is kept as an empty object, all evidence of the other process will be deleted once.
    // First retain the site again failed, the calling party must clearly process recovery, cannot silently cover.
    const backupPath = await backupCorruptFile(filePath).catch(() => undefined);
    const evidence = backupPath ? ` Backup: ${backupPath}` : "";
    throw new Error(`Shared Orvlet credentials are corrupt: ${filePath}.${evidence}`, {
      cause: error,
    });
  }
}

async function mutateRawCredentialRecord(
  filePath: string,
  mutation: (value: Record<string, string>) => void | Promise<void>,
): Promise<void> {
  // CLI, Set the page and session It may be different Node The process; the lock must be covered in full
  // read-modify-write, Individual atoms rename It can only be half-written, and it can not be old and new key.
  await withFileLock(filePath, async () => {
    const value = await readRawCredentialRecord(filePath);
    await mutation(value);
    await atomicWritePrivateTextFile(filePath, `${JSON.stringify(value, null, 2)}\n`);
  });
  const listeners = [...(credentialChangeListeners.get(filePath) ?? [])];
  // with the process Registry Source New evidence must be observed before the logging returns; individual observer fails should not
  // The atom has been destroyed Credential Finding to write failure.
  await Promise.allSettled(listeners.map((listener) => listener()));
}

function parseCredentialRecord(value: unknown): Record<string, string> {
  if (!isRecord(value)) {
    throw new Error("Credential record must be an object");
  }

  const result: Record<string, string> = {};
  for (const [key, entry] of Object.entries(value)) {
    if (typeof entry !== "string") {
      throw new Error(`Credential record value must be a string: ${key}`);
    }
    result[key] = entry;
  }
  return result;
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) {
    return undefined;
  }
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}

function validateCredentialKey(key: string): string {
  const trimmed = key.trim();
  if (trimmed.length === 0) {
    throw new Error("Credential key must not be empty");
  }
  return trimmed;
}

function validateCredentialValue(value: string): string {
  if (value.length === 0) {
    throw new Error("Credential value must not be empty");
  }
  return value;
}

function resolveUserPath(value: string): string {
  if (value === "~") {
    return homedir();
  }
  if (value.startsWith("~/")) {
    return join(homedir(), value.slice(2));
  }
  return resolve(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
