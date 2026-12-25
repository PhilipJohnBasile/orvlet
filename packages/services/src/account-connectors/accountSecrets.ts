// Account secrets (specs/account-connectors.md, "Credentials"): one `account-connector:<id>` record
// in the Host's OS-backed credential file, a JSON object of the kind's secret fields, encrypted with
// the Host's cipher and changed under the credential file lock. Without OS-backed encryption a
// secret cannot be saved (fail closed). The renderer never reads a secret back.
import {
  accountConnectorSecretKey,
  accountConnectorSecretSchemas,
  type AccountConnectorKind,
  type AccountConnectorSecret,
} from "@orvlet/shared/account-connectors";
import { getCredentialsFile, readCredentialRecords, runCredentialFileTransaction } from "../credential/credentialService.js";
import type { CredentialCipherProvider } from "../credential/providers/credentialCipherProvider.js";
import { accountError } from "./accountErrors.js";

export interface AccountSecretStore {
  /** The stored secret, or null when none is saved or it cannot be decrypted by this Host. */
  load<K extends AccountConnectorKind>(kind: K, accountId: string): Promise<AccountConnectorSecret<K> | null>;
  /** Replaces the secret; `patch` keys absent keep their saved value (a refresh-token rotation keeps the client secret). */
  save<K extends AccountConnectorKind>(kind: K, accountId: string, patch: Partial<AccountConnectorSecret<K>>): Promise<void>;
  /** Removes named fields (a revoked refresh token); the record is deleted when nothing is left. */
  remove(accountId: string, fields?: readonly string[]): Promise<void>;
}

export function createAccountSecretStore(options: { cipher: CredentialCipherProvider; filePath?: string }): AccountSecretStore {
  const filePath = options.filePath ?? getCredentialsFile();
  const cipher = options.cipher;
  const parse = <K extends AccountConnectorKind>(kind: K, text: string | null): AccountConnectorSecret<K> | null => {
    if (text === null) return null;
    try {
      const parsed = accountConnectorSecretSchemas[kind].safeParse(JSON.parse(text));
      return parsed.success ? (parsed.data as AccountConnectorSecret<K>) : null;
    } catch {
      return null;
    }
  };
  const decrypt = async (stored: string | undefined): Promise<string | null> => {
    if (stored === undefined) return null;
    try {
      return await cipher.decrypt(stored);
    } catch {
      return null;
    }
  };
  return {
    async load(kind, accountId) {
      const records = await readCredentialRecords(filePath);
      return parse(kind, await decrypt(records[accountConnectorSecretKey(accountId)]));
    },
    async save(kind, accountId, patch) {
      const key = accountConnectorSecretKey(accountId);
      await runCredentialFileTransaction(filePath, async (records) => {
        const current = (parse(kind, await decrypt(records[key])) ?? {}) as Record<string, unknown>;
        const merged: Record<string, unknown> = { ...current };
        for (const [field, value] of Object.entries(patch)) {
          if (value === undefined) delete merged[field];
          else merged[field] = value;
        }
        const validated = accountConnectorSecretSchemas[kind].safeParse(merged);
        if (!validated.success) throw accountError("invalid", validated.error.issues[0]?.message ?? "The secret is not valid.");
        let encrypted: string;
        try {
          encrypted = await cipher.encrypt(JSON.stringify(validated.data));
        } catch {
          throw accountError("unavailable", "OS credential storage is unavailable, so the secret was not saved. Unlock your system keychain and try again.");
        }
        records[key] = encrypted;
        return { changed: true, result: undefined };
      });
    },
    async remove(accountId, fields) {
      const key = accountConnectorSecretKey(accountId);
      await runCredentialFileTransaction(filePath, async (records) => {
        if (!(key in records)) return { changed: false, result: undefined };
        if (!fields) {
          delete records[key];
          return { changed: true, result: undefined };
        }
        const text = await decrypt(records[key]);
        let current: Record<string, unknown> = {};
        try {
          current = text ? (JSON.parse(text) as Record<string, unknown>) : {};
        } catch {
          current = {};
        }
        for (const field of fields) delete current[field];
        if (Object.keys(current).length === 0) {
          delete records[key];
          return { changed: true, result: undefined };
        }
        records[key] = await cipher.encrypt(JSON.stringify(current));
        return { changed: true, result: undefined };
      });
    },
  };
}
