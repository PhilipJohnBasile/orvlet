// Durable (account settings, secret) binding and write-ahead transition fence
// (specs/account-connectors.md, "Account model", "Credentials", "Failure semantics").
import { createHash } from "node:crypto";
import { mkdir, stat, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { AccountConnectorKind } from "../account-connectors/accounts.js";
import { atomicWritePrivateTextFile } from "./privateFilePersistence.js";

function sha256Hex(input: string): string {
  return createHash("sha256").update(input).digest("hex");
}

function staticSecretMaterial(kind: AccountConnectorKind, secret: unknown): string {
  const record = (secret && typeof secret === "object" ? secret : {}) as Record<string, unknown>;
  switch (kind) {
    case "mail":
    case "carddav":
    case "webdav":
      return typeof record.password === "string" ? record.password : "";
    case "slack":
      return typeof record.token === "string" ? record.token : "";
    case "s3":
      return typeof record.secretAccessKey === "string" ? record.secretAccessKey : "";
    case "google":
      return typeof record.clientSecret === "string" ? record.clientSecret : "";
    case "microsoft365":
      return "oauth-public-client";
  }
}

/** Domain-separated SHA-256 digest binding an account's non-volatile saved secret material to its record. */
export function computeAccountSecretBinding(
  account: { id: string; kind: AccountConnectorKind },
  secret: unknown,
): string {
  const material = staticSecretMaterial(account.kind, secret);
  return `sb1_${sha256Hex(`orvlet-account-secret-binding-v1\u0000${account.id}\u0000${account.kind}\u0000${material}`)}`;
}

export function accountSecretTransitionFilePath(storeFilePath: string, accountId: string): string {
  return `${storeFilePath}.tx-${sha256Hex(accountId).slice(0, 24)}.json`;
}

export async function beginAccountSecretTransition(
  storeFilePath: string | undefined,
  params: { accountId: string; op: "save" | "remove"; startedAt: number },
): Promise<void> {
  if (!storeFilePath) return;
  const txPath = accountSecretTransitionFilePath(storeFilePath, params.accountId);
  await mkdir(dirname(txPath), { recursive: true, mode: 0o700 });
  await atomicWritePrivateTextFile(
    txPath,
    `${JSON.stringify({ version: 1, accountId: params.accountId, op: params.op, startedAt: params.startedAt })}\n`,
  );
}

export async function clearAccountSecretTransition(
  storeFilePath: string | undefined,
  accountId: string,
): Promise<void> {
  if (!storeFilePath) return;
  const txPath = accountSecretTransitionFilePath(storeFilePath, accountId);
  try {
    await unlink(txPath);
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return;
    throw error;
  }
}

export async function hasIncompleteAccountSecretTransition(
  storeFilePath: string | undefined,
  accountId: string,
): Promise<boolean> {
  if (!storeFilePath) return false;
  const txPath = accountSecretTransitionFilePath(storeFilePath, accountId);
  try {
    await stat(txPath);
    return true;
  } catch (error) {
    if ((error as { code?: unknown } | null)?.code === "ENOENT") return false;
    return true;
  }
}

export async function accountSecretTransitionConflictMessage(params: {
  storeFilePath: string | undefined;
  account: { id: string; kind: AccountConnectorKind; label: string; secretBinding?: string | undefined };
  secret: unknown;
}): Promise<string | null> {
  const { storeFilePath, account, secret } = params;
  if (await hasIncompleteAccountSecretTransition(storeFilePath, account.id)) {
    return `An earlier update to the configuration or credentials of "${account.label}" did not finish saving; open Settings → Connectors → Accounts and save it again before using it.`;
  }
  if (account.secretBinding !== undefined && computeAccountSecretBinding(account, secret) !== account.secretBinding) {
    return `The saved configuration or credentials of "${account.label}" changed without a matching account update; open Settings → Connectors → Accounts and save it again before using it.`;
  }
  return null;
}
