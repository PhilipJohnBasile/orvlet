import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { acquireFileLock } from "@orvlet/shared/node";
import { ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE } from "@orvlet/shared";
import type { SharedOrvletCredentialStore } from "../auth/shared-credentials.js";
import { isRecord, mcpOAuthCredentialKey } from "./oauth-credentials.js";

const MCP_OAUTH_PENDING_AUTHORIZATION_KEY = "pending_authorization";

/**
 * Contention wait budget for the authorization lease.
 *
 * A value of 0 cannot be used: `acquireFileLock` first checks `elapsed >= maxWaitMs` during contention, trying to reclaim
 * an abandoned lock. Zero wait times out immediately and never runs the owner-dead check; after the lock-holding process crashes, the authorization function
 * will not be permanently unavailable. A short budget guarantees "at least one owner-dead reclamation before failure" while the follower's
 * additional delays limit the number of unintentional cases in the human-machine authorization process.
 */
const AUTHORIZATION_LEASE_MAX_WAIT_MS = 250;
const AUTHORIZATION_LEASE_RETRY_DELAYS_MS = [25] as const;
const AUTHORIZATION_LEASE_OWNERLESS_GRACE_MS = 100;

interface McpOAuthAuthorizationLease {
  attemptId: string;
  release(): Promise<void>;
}

/**
 * Lease file path.
 *
 * The basename allows only hash characters: the credential key prefix has the form `mcp:oauth:<hash>`. A fake name
 * with characters illegal on Windows would make the entire authorization process on Windows fail.
 */
function resolveAuthorizationLeasePath(credentialsFilePath: string, keyPrefix: string): string {
  return join(dirname(credentialsFilePath), `${sanitizeKeyPrefix(keyPrefix)}.authz`);
}

export function sanitizeKeyPrefix(keyPrefix: string): string {
  return keyPrefix.replaceAll(/[^a-zA-Z0-9-]/g, "-");
}

/**
 * Try to be authorized leader. Not to get back `undefined`(calling to turn follower), Not to stop waiting.
 *
 * The same reason to compete with the process `mkdir` Guarantees of the Second: caller of `mkdir` received EEXIST, I read later
 * owner PID It is the process itself and survive, so it will not be mistakenly recycled, correctly lowered to follower. There is no need for additional
 * Registration in the process.
 */
export async function tryAcquireAuthorizationLease(input: {
  credentialsFilePath: string;
  keyPrefix: string;
}): Promise<McpOAuthAuthorizationLease | undefined> {
  const leasePath = resolveAuthorizationLeasePath(input.credentialsFilePath, input.keyPrefix);
  try {
    const release = await acquireFileLock(
      leasePath,
      AUTHORIZATION_LEASE_RETRY_DELAYS_MS,
      AUTHORIZATION_LEASE_OWNERLESS_GRACE_MS,
      AUTHORIZATION_LEASE_MAX_WAIT_MS,
    );
    return {
      attemptId: randomBytes(16).toString("hex"),
      release,
    };
  } catch (error) {
    if (getErrorCode(error) === ORVLET_FILE_LOCK_TIMEOUT_ERROR_CODE) return undefined;
    // EACCES/EPERM If the catalogue is not available, the cross-authorization cannot succeed in any way and must be reported, rather than downgraded in silence.
    throw error;
  }
}

interface PendingAuthorizationRecord {
  attemptId: string;
  authorizationUrl: string;
  baselineGeneration?: string;
  expiresAt: number;
  state: string;
}

interface StoredPendingAuthorization {
  attempt_id: string;
  authorization_url: string;
  baseline_generation?: string;
  expires_at: number;
  state: string;
}

export async function publishPendingAuthorization(
  credentialStore: SharedOrvletCredentialStore,
  keyPrefix: string,
  record: PendingAuthorizationRecord,
): Promise<void> {
  const stored: StoredPendingAuthorization = {
    attempt_id: record.attemptId,
    authorization_url: record.authorizationUrl,
    ...(record.baselineGeneration === undefined
      ? {}
      : { baseline_generation: record.baselineGeneration }),
    expires_at: record.expiresAt,
    state: record.state,
  };
  await credentialStore.save(pendingKey(keyPrefix), JSON.stringify(stored));
}

/** to read pending; It is considered to be not existing ( TTL It is only used to show judgments and does not take over the meaning of lock ownership). */
export async function loadPendingAuthorization(
  credentialStore: SharedOrvletCredentialStore,
  keyPrefix: string,
  now = Date.now(),
): Promise<PendingAuthorizationRecord | undefined> {
  const raw = await credentialStore.load(pendingKey(keyPrefix));
  if (!raw) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (
    !isRecord(parsed) ||
    typeof parsed.attempt_id !== "string" ||
    typeof parsed.authorization_url !== "string" ||
    typeof parsed.state !== "string" ||
    typeof parsed.expires_at !== "number"
  ) {
    return undefined;
  }
  if (parsed.expires_at <= now) return undefined;
  return {
    attemptId: parsed.attempt_id,
    authorizationUrl: parsed.authorization_url,
    ...(typeof parsed.baseline_generation === "string"
      ? { baselineGeneration: parsed.baseline_generation }
      : {}),
    expiresAt: parsed.expires_at,
    state: parsed.state,
  };
}

/**
 * Only remove the book attempt Published pending.
 *
 * Removing must be attempt CAS: previous leader of `finally` If unconditionally removed, the new will be removed leader Just published
 * pending, follower Lost permission URL. First read the current value to confirm affiliation, then to the original value compare-and-delete.
 */
export async function deletePendingAuthorizationIfOwned(
  credentialStore: SharedOrvletCredentialStore,
  keyPrefix: string,
  attemptId: string,
): Promise<boolean> {
  const key = pendingKey(keyPrefix);
  const raw = await credentialStore.load(key);
  if (!raw) return false;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    // The remaining value that cannot be analyzed is cleared only when it is actually the current value.
    return await credentialStore.deleteIfValue(key, raw);
  }
  if (!isRecord(parsed) || parsed.attempt_id !== attemptId) return false;
  return await credentialStore.deleteIfValue(key, raw);
}

function pendingKey(keyPrefix: string): string {
  return mcpOAuthCredentialKey(keyPrefix, MCP_OAUTH_PENDING_AUTHORIZATION_KEY);
}

function getErrorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null || !("code" in error)) return undefined;
  const code = (error as { code?: unknown }).code;
  return typeof code === "string" ? code : undefined;
}
