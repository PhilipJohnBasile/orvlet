// CalDAV Host storage (specs/caldav-calendar-accounts.md, "Ownership"): the accounts file and one
// cache file per account, 0600, written atomically under a file lock. An unreadable accounts file is
// kept aside and never overwritten; a corrupt cache is set aside and rebuilt by an explicit sync.
import { randomBytes } from "node:crypto";
import { lstat, mkdir, readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  calDavAccountsFileSchema,
  calDavCacheSchema,
  type CalDavAccount,
  type CalDavAccountsFile,
  type CalDavCache,
} from "@orvlet/shared/caldav";

const ACCOUNTS_MAX_BYTES = 1 * 1_048_576;
const CACHE_MAX_BYTES = 16 * 1_048_576;

export interface CalDavStore {
  readAccounts(): Promise<{ accounts: CalDavAccount[]; problem?: string }>;
  updateAccounts(action: (accounts: CalDavAccount[]) => CalDavAccount[]): Promise<CalDavAccount[]>;
  readCache(accountId: string): Promise<CalDavCache>;
  saveCache(cache: CalDavCache): Promise<void>;
  removeCache(accountId: string): Promise<void>;
}

export function calDavAccountsFilePath(dataRoot: string): string {
  return join(dataRoot, "caldav", "accounts.json");
}

export function calDavCacheFilePath(dataRoot: string, accountId: string): string {
  return join(dataRoot, "caldav", "cache", `${accountId}.json`);
}

async function setAside(path: string): Promise<string | undefined> {
  const target = `${path}.unreadable-${Date.now()}-${randomBytes(3).toString("hex")}`;
  try {
    await rename(path, target);
    return target;
  } catch {
    return undefined;
  }
}

async function readBounded(path: string, maxBytes: number): Promise<string | undefined> {
  try {
    const info = await lstat(path);
    if (!info.isFile() || info.isSymbolicLink() || info.size > maxBytes)
      throw new Error("The CalDAV file is not a bounded regular file; it was kept unchanged.");
    return await readFile(path, "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return undefined;
    throw error;
  }
}

export function createCalDavStore(options: { dataRoot: string }): CalDavStore {
  const accountsFile = calDavAccountsFilePath(options.dataRoot);
  const emptyCache = (accountId: string): CalDavCache => ({
    version: 1,
    accountId,
    calendars: [],
    events: [],
    conflicts: [],
    errors: [],
  });

  const readAccounts = async (): Promise<{ accounts: CalDavAccount[]; problem?: string }> => {
    const raw = await readBounded(accountsFile, ACCOUNTS_MAX_BYTES);
    if (raw === undefined) return { accounts: [] };
    try {
      return { accounts: calDavAccountsFileSchema.parse(JSON.parse(raw)).accounts };
    } catch {
      const kept = await setAside(accountsFile);
      return {
        accounts: [],
        problem: `The CalDAV accounts file could not be read; it was set aside${kept ? " as a backup" : ""}.`,
      };
    }
  };

  return {
    readAccounts,
    async updateAccounts(action) {
      await mkdir(join(options.dataRoot, "caldav"), { recursive: true, mode: 0o700 });
      return withFileLock(accountsFile, async () => {
        const current = await readAccounts();
        const accounts = action(current.accounts);
        const file: CalDavAccountsFile = calDavAccountsFileSchema.parse({ version: 1, accounts });
        await atomicWritePrivateTextFile(accountsFile, JSON.stringify(file));
        return accounts;
      });
    },
    async readCache(accountId) {
      const path = calDavCacheFilePath(options.dataRoot, accountId);
      const raw = await readBounded(path, CACHE_MAX_BYTES);
      if (raw === undefined) return emptyCache(accountId);
      try {
        return calDavCacheSchema.parse(JSON.parse(raw));
      } catch {
        await setAside(path);
        return emptyCache(accountId);
      }
    },
    async saveCache(cache) {
      await mkdir(join(options.dataRoot, "caldav", "cache"), { recursive: true, mode: 0o700 });
      const path = calDavCacheFilePath(options.dataRoot, cache.accountId);
      const body = JSON.stringify(calDavCacheSchema.parse(cache));
      if (Buffer.byteLength(body) > CACHE_MAX_BYTES)
        throw new Error("The CalDAV cache is larger than Orvlet accepts.");
      await withFileLock(path, async () => atomicWritePrivateTextFile(path, body));
    },
    async removeCache(accountId) {
      const path = calDavCacheFilePath(options.dataRoot, accountId);
      await setAside(path);
    },
  };
}
