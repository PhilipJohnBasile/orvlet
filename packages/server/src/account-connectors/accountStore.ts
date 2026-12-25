// The accounts file of the account connectors (specs/account-connectors.md, "Accounts"):
// `{data root}/account-connectors/accounts.json`, mode 0600, written atomically under a file lock,
// validated on every read. A missing file is no accounts; an unreadable file is kept aside and
// nothing from it is used.
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { atomicWritePrivateTextFile, backupCorruptFile, withFileLock } from "@orvlet/shared/node";
import { accountConnectorsFileSchema, type AccountConnectorAccount, type AccountConnectorsFile } from "@orvlet/shared/account-connectors";

export interface AccountStoreRead {
  accounts: AccountConnectorAccount[];
  /** Why the file could not be used, when it could not (its content was kept aside). */
  problem?: string;
}

export function accountsFilePath(dataRoot: string): string {
  return join(dataRoot, "account-connectors", "accounts.json");
}

function getErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

export class AccountStore {
  constructor(readonly file: string) {}

  async read(): Promise<AccountStoreRead> {
    let raw: string;
    try {
      raw = await readFile(this.file, "utf8");
    } catch (error) {
      if (getErrorCode(error) === "ENOENT") return { accounts: [] };
      return { accounts: [], problem: `The accounts file could not be read (${getErrorCode(error) ?? "error"}).` };
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return { accounts: [], problem: await this.keepAside("is not valid JSON") };
    }
    const result = accountConnectorsFileSchema.safeParse(parsed);
    if (!result.success) return { accounts: [], problem: await this.keepAside("does not match the expected shape") };
    return { accounts: result.data.accounts };
  }

  private async keepAside(reason: string): Promise<string> {
    try {
      const backup = await backupCorruptFile(this.file);
      return `The accounts file ${reason}; it was kept aside as ${backup} and no account from it is used.`;
    } catch {
      return `The accounts file ${reason}; no account from it is used.`;
    }
  }

  /** One read-modify-write under the file lock; `mutate` returns the accounts to store. */
  async mutate<T>(mutate: (accounts: AccountConnectorAccount[]) => Promise<{ accounts: AccountConnectorAccount[]; result: T }> | { accounts: AccountConnectorAccount[]; result: T }): Promise<T> {
    await mkdir(dirname(this.file), { recursive: true, mode: 0o700 });
    return withFileLock(this.file, async () => {
      const current = await this.read();
      if (current.problem) throw new Error(current.problem);
      const { accounts, result } = await mutate(current.accounts);
      const file: AccountConnectorsFile = accountConnectorsFileSchema.parse({ version: 1, accounts });
      await atomicWritePrivateTextFile(this.file, `${JSON.stringify(file, null, 2)}\n`);
      return result;
    });
  }
}
