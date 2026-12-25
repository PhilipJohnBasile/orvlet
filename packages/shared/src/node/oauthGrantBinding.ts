// Coherent OAuth grant-to-identity binding and generation-fenced transition locking
// for Google and Microsoft 365 connectors (specs/account-connectors.md, specs/proactive-watcher.md).
import { createHash, randomBytes } from "node:crypto";
import { mkdir, readFile, unlink } from "node:fs/promises";
import { dirname } from "node:path";
import type { OAuthGrantBinding } from "../account-connectors/accounts.js";
import { atomicWritePrivateTextFile, withFileLock } from "./privateFilePersistence.js";

export interface OAuthBoundAccountShape {
  id: string;
  label: string;
  identity?: string | undefined;
  oauthGrant?: OAuthGrantBinding | undefined;
}

export interface OAuthCredentialGeneration {
  grantId: string | null;
  refreshToken: string;
  grantKey: string;
}

const inProcessQueuesByPath = new Map<string, Promise<void>>();
const inProcessQueuesByStore = new WeakMap<object, Promise<void>>();

function enqueueInProcess<T>(
  getTail: () => Promise<void> | undefined,
  setTail: (next: Promise<void>) => void,
  clearTail: (done: Promise<void>) => void,
  fn: () => Promise<T>,
): Promise<T> {
  const prev = getTail() ?? Promise.resolve();
  let release!: () => void;
  const gate = new Promise<void>((r) => {
    release = r;
  });
  const chained = prev.then(() => gate);
  setTail(chained);
  return prev.then(fn).finally(() => {
    release();
    clearTail(chained);
  });
}

/**
 * Serializes paired `(account, secret)` OAuth state transitions across both in-process callers
 * (sharing `storeKey` or `lockFilePath`) and separate OS processes (via `withFileLock` on
 * `${lockFilePath}.transition`). Network I/O must stay outside this lock.
 */
export async function withOAuthTransitionLock<T>(
  target: { storeKey: object; lockFilePath?: string | undefined },
  fn: () => Promise<T>,
): Promise<T> {
  const filePath = target.lockFilePath?.trim();
  if (filePath) {
    const transitionPath = `${filePath}.transition`;
    return enqueueInProcess(
      () => inProcessQueuesByPath.get(transitionPath),
      (next) => inProcessQueuesByPath.set(transitionPath, next),
      (done) => {
        if (inProcessQueuesByPath.get(transitionPath) === done) inProcessQueuesByPath.delete(transitionPath);
      },
      async () => {
        await mkdir(dirname(transitionPath), { recursive: true, mode: 0o700 });
        return withFileLock(transitionPath, fn);
      },
    );
  }
  return enqueueInProcess(
    () => inProcessQueuesByStore.get(target.storeKey),
    (next) => inProcessQueuesByStore.set(target.storeKey, next),
    (done) => {
      if (inProcessQueuesByStore.get(target.storeKey) === done) inProcessQueuesByStore.delete(target.storeKey);
    },
    fn,
  );
}

export function matchesOAuthCredentialGeneration(params: {
  expected: OAuthCredentialGeneration;
  currentGrantId: string | null | undefined;
  currentRefreshToken: string | null | undefined;
  currentGrantKey: string | null | undefined;
}): boolean {
  return (
    (params.currentGrantId ?? null) === params.expected.grantId &&
    params.currentRefreshToken === params.expected.refreshToken &&
    params.currentGrantKey === params.expected.grantKey
  );
}

export function oauthRefreshTokenDigest(
  accountId: string,
  identity: string,
  refreshToken: string,
): string {
  return createHash("sha256")
    .update(`orvlet-oauth-grant-v1:${accountId}:${identity.trim().toLowerCase()}:${refreshToken}`)
    .digest("hex");
}

export function createOAuthGrantBinding(
  accountId: string,
  identity: string,
  refreshToken: string,
): OAuthGrantBinding {
  return {
    id: `grant_${randomBytes(16).toString("hex")}`,
    identity: identity.trim(),
    refreshTokenDigest: oauthRefreshTokenDigest(accountId, identity, refreshToken),
  };
}

export function rotateOAuthGrantBinding(
  grant: OAuthGrantBinding,
  accountId: string,
  refreshToken: string,
): OAuthGrantBinding {
  return {
    ...grant,
    refreshTokenDigest: oauthRefreshTokenDigest(accountId, grant.identity, refreshToken),
  };
}

export function hasCoherentSignedInOAuthGrant(
  account: OAuthBoundAccountShape,
  refreshToken: string | undefined,
): boolean {
  if (!refreshToken || !account.oauthGrant || !account.identity) return false;
  if (account.identity.trim() !== account.oauthGrant.identity.trim()) return false;
  return account.oauthGrant.refreshTokenDigest === oauthRefreshTokenDigest(account.id, account.identity, refreshToken);
}

/**
 * Checks whether an OAuth account and its stored refresh token are coherent for dispatch.
 * Returns `null` when coherent, or a user-facing conflict message when split or unbound.
 */
export function oauthGrantConflictMessage(params: {
  account: OAuthBoundAccountShape;
  refreshToken: string | undefined;
  requireBoundGrant: boolean;
}): string | null {
  const { account, refreshToken, requireBoundGrant } = params;
  if (!refreshToken) {
    if (requireBoundGrant && account.oauthGrant) {
      return `The OAuth sign-in state for "${account.label}" changed since this action was proposed; sign in again before sending.`;
    }
    return null;
  }
  if (account.oauthGrant) {
    if (!hasCoherentSignedInOAuthGrant(account, refreshToken)) {
      return `The OAuth sign-in state for "${account.label}" changed or is out of sync with its saved credentials; nothing was sent. Sign in again in Settings → Connectors → Accounts.`;
    }
    return null;
  }
  if (requireBoundGrant) {
    return `The OAuth grant for "${account.label}" is not bound to a verified sender identity; sign in again in Settings → Connectors → Accounts.`;
  }
  return null;
}

export function oauthRevisionSecretMaterial(params: {
  account: OAuthBoundAccountShape;
  clientSecret?: unknown;
  refreshToken?: unknown;
}): Record<string, unknown> {
  const clientSecretHash =
    typeof params.clientSecret === "string" && params.clientSecret.length > 0
      ? createHash("sha256").update(params.clientSecret).digest("hex")
      : null;
  const refreshToken =
    typeof params.refreshToken === "string" && params.refreshToken.length > 0
      ? params.refreshToken
      : undefined;
  if (hasCoherentSignedInOAuthGrant(params.account, refreshToken)) {
    return {
      clientSecretHash,
      signedIn: true,
      grantId: params.account.oauthGrant!.id,
    };
  }
  return {
    clientSecretHash,
    signedIn: false,
    grantId: null,
    splitTokenDigest: refreshToken ? oauthRefreshTokenDigest(params.account.id, params.account.identity ?? "", refreshToken) : null,
  };
}

export interface OAuthSignInAttemptSnapshot {
  attemptId: string;
  accountId: string;
  startedAt: number;
  initialGrantId: string | null;
  initialIdentity: string | null;
  initialRefreshToken: string | null;
  expectedSettingsJson: string;
  expectedClientSecret: string | null;
}

export function createOAuthSignInAttemptId(): string {
  return `signin_${randomBytes(16).toString("hex")}`;
}

function oauthSignInClaimPath(accountsFilePath: string, accountId: string): string {
  const hash = createHash("sha256").update(accountId).digest("hex").slice(0, 24);
  return `${accountsFilePath}.signin-${hash}.json`;
}

export async function writeOAuthSignInClaim(
  accountsFilePath: string | undefined,
  accountId: string,
  attemptId: string,
  startedAt: number,
): Promise<void> {
  if (!accountsFilePath) return;
  const claimPath = oauthSignInClaimPath(accountsFilePath, accountId);
  await mkdir(dirname(claimPath), { recursive: true, mode: 0o700 });
  await atomicWritePrivateTextFile(
    claimPath,
    `${JSON.stringify({ accountId, attemptId, startedAt })}\n`,
  );
}

export async function readOAuthSignInClaim(
  accountsFilePath: string | undefined,
  accountId: string,
): Promise<{ attemptId?: string; startedAt?: number } | null> {
  if (!accountsFilePath) return null;
  try {
    return JSON.parse(await readFile(oauthSignInClaimPath(accountsFilePath, accountId), "utf8")) as {
      attemptId?: string;
      startedAt?: number;
    };
  } catch {
    return null;
  }
}

export async function clearOAuthSignInClaim(
  accountsFilePath: string | undefined,
  accountId: string,
  onlyIfAttemptId?: string,
): Promise<void> {
  if (!accountsFilePath) return;
  const claimPath = oauthSignInClaimPath(accountsFilePath, accountId);
  if (onlyIfAttemptId) {
    const existing = await readOAuthSignInClaim(accountsFilePath, accountId);
    if (existing?.attemptId !== onlyIfAttemptId) return;
  }
  await unlink(claimPath).catch(() => undefined);
}

export async function oauthSignInCommitConflictMessage(params: {
  accountsFilePath: string | undefined;
  snapshot: OAuthSignInAttemptSnapshot;
  currentSettingsJson: string;
  currentClientSecret: string | null;
  currentGrantId: string | null;
  currentIdentity: string | null;
  currentRefreshToken: string | null;
}): Promise<string | null> {
  const {
    accountsFilePath,
    snapshot,
    currentSettingsJson,
    currentClientSecret,
    currentGrantId,
    currentIdentity,
    currentRefreshToken,
  } = params;
  if (accountsFilePath) {
    const claim = await readOAuthSignInClaim(accountsFilePath, snapshot.accountId);
    if (!claim || claim.attemptId !== snapshot.attemptId) {
      return "Another sign-in or cancellation superseded this attempt; nothing was overwritten.";
    }
  }
  if (currentSettingsJson !== snapshot.expectedSettingsJson) {
    return "The account settings changed during sign-in; sign in again.";
  }
  if (currentClientSecret !== snapshot.expectedClientSecret) {
    return "The OAuth client secret changed during sign-in; sign in again.";
  }
  if (snapshot.initialGrantId !== null) {
    if (currentGrantId !== snapshot.initialGrantId) {
      return "Another sign-in updated this account while this attempt was finishing; nothing was overwritten.";
    }
  } else if (
    currentGrantId !== null ||
    currentIdentity !== snapshot.initialIdentity ||
    currentRefreshToken !== snapshot.initialRefreshToken
  ) {
    return "Another sign-in updated this account while this attempt was finishing; nothing was overwritten.";
  }
  return null;
}

export function canonicalSecretSnapshotJson(secret: unknown): string {
  if (!secret || typeof secret !== "object") return "null";
  const record = secret as Record<string, unknown>;
  return JSON.stringify(
    Object.keys(record)
      .sort()
      .map((key) => [key, record[key] ?? null]),
  );
}
