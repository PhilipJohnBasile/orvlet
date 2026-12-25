// The accounts file of the Local Host (specs/account-connectors.md, "Accounts"):
// `{data root}/account-connectors/accounts.json`, mode 0600, written atomically under the file
// lock, validated as a whole on every read. No secret is ever in it.
import { randomBytes } from "node:crypto";
import { readFile, rename } from "node:fs/promises";
import { join } from "node:path";
import { atomicWritePrivateTextFile, withFileLock } from "@orvlet/shared/node";
import {
  ACCOUNT_CONNECTOR_MAX_ACCOUNTS,
  ACCOUNT_CONNECTOR_MAX_PROJECTS,
  accountConnectorAccountSchema,
  accountConnectorsFileSchema,
  type AccountConnectorAccount,
  type AccountConnectorsFile,
} from "@orvlet/shared/account-connectors";
import { createServiceLogger } from "../logger/serviceLogger.js";

const logger = createServiceLogger("accountConnectors.store");

export const ACCOUNT_CONNECTORS_DIR = "account-connectors";
export const ACCOUNTS_FILE_NAME = "accounts.json";

export function accountsFilePath(dataRoot: string): string {
  return join(dataRoot, ACCOUNT_CONNECTORS_DIR, ACCOUNTS_FILE_NAME);
}

export interface AccountStoreReadResult {
  accounts: AccountConnectorAccount[];
  /** Why the file could not be used; the accounts are then empty and nothing is written over the file. */
  problem?: string;
}

export interface AccountStore {
  /** Backing file path when persisted on disk (used for cross-process paired transition locks). */
  readonly filePath?: string | undefined;
  read(): Promise<AccountStoreReadResult>;
  /** One read-modify-write under the lock; `mutate` returns the next account list or null to leave the file. */
  update<T>(mutate: (accounts: AccountConnectorAccount[]) => Promise<{ accounts: AccountConnectorAccount[] | null; result: T }>): Promise<T>;
}

export function newAccountId(): string {
  return `acct-${randomBytes(6).toString("hex")}`;
}

function getErrorCode(error: unknown): string | undefined {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === "string" ? code : undefined;
}

async function keepAside(filePath: string): Promise<string | undefined> {
  const aside = `${filePath}.unreadable-${Date.now()}`;
  try {
    await rename(filePath, aside);
    return aside;
  } catch {
    return undefined;
  }
}

/** Reads and validates the file. An unreadable file is kept aside once and reported; nothing of it is used. */
async function readFileState(filePath: string): Promise<AccountStoreReadResult> {
  let text: string;
  try {
    text = await readFile(filePath, "utf8");
  } catch (error) {
    if (getErrorCode(error) === "ENOENT") return { accounts: [] };
    return { accounts: [], problem: `The accounts file could not be read (${getErrorCode(error) ?? "error"}).` };
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    const aside = await keepAside(filePath);
    logger.warn(undefined, "accounts file is not JSON; kept aside", { aside: Boolean(aside) });
    return { accounts: [], problem: "The accounts file was not valid JSON. It was set aside and no account from it is used." };
  }
  const validated = accountConnectorsFileSchema.safeParse(parsed);
  if (!validated.success) {
    const aside = await keepAside(filePath);
    logger.warn(undefined, "accounts file failed validation; kept aside", { aside: Boolean(aside) });
    return { accounts: [], problem: "The accounts file did not match the expected format. It was set aside and no account from it is used." };
  }
  return { accounts: validated.data.accounts };
}

export function createAccountStore(options: { dataRoot: () => string }): AccountStore {
  const filePath = () => accountsFilePath(options.dataRoot());
  return {
    get filePath() {
      return filePath();
    },
    read: () => readFileState(filePath()),
    update: (mutate) =>
      withFileLock(filePath(), async () => {
        const current = await readFileState(filePath());
        const next = await mutate(current.accounts);
        if (next.accounts) {
          if (next.accounts.length > ACCOUNT_CONNECTOR_MAX_ACCOUNTS) throw new Error(`At most ${ACCOUNT_CONNECTOR_MAX_ACCOUNTS} accounts can be saved.`);
          const file: AccountConnectorsFile = accountConnectorsFileSchema.parse({ version: 1, accounts: next.accounts });
          await atomicWritePrivateTextFile(filePath(), `${JSON.stringify(file, null, 2)}\n`);
        }
        return next.result;
      }),
  };
}

/** Validates a draft from Settings as a complete account record (the Host trusts nothing from the renderer). */
export function validateAccountDraft(
  draft: Record<string, unknown>,
  existing: AccountConnectorAccount | undefined,
  now: number,
): { ok: true; account: AccountConnectorAccount } | { ok: false; message: string } {
  const candidate = {
    ...draft,
    id: existing?.id ?? newAccountId(),
    createdAt: existing?.createdAt ?? now,
    projects: existing ? existing.projects : (Array.isArray(draft.projects) ? draft.projects : []),
    ...(existing?.identity && draft.kind === existing.kind ? { identity: existing.identity } : {}),
    ...(existing?.secretBinding && draft.kind === existing.kind ? { secretBinding: existing.secretBinding } : {}),
    ...((existing?.kind === "google" || existing?.kind === "microsoft365") && existing.oauthGrant && draft.kind === existing.kind
      ? { oauthGrant: existing.oauthGrant }
      : {}),
  };
  const parsed = accountConnectorAccountSchema.safeParse(candidate);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const path = issue?.path.filter((part) => typeof part === "string").join(".");
    return { ok: false, message: `${path ? `${path}: ` : ""}${issue?.message ?? "The account is not valid."}` };
  }
  if (parsed.data.projects.length > ACCOUNT_CONNECTOR_MAX_PROJECTS) return { ok: false, message: "Too many projects use this account." };
  return { ok: true, account: parsed.data };
}
