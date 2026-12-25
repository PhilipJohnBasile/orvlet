// Pairing codes, device tokens and per-source limits for remote control
// (specs/remote-control.md, "Pairing", "Device tokens", "Request checks"). Pure apart from
// randomness, which callers may replace in tests.
import { createHash, randomBytes, randomInt, randomUUID, timingSafeEqual } from "node:crypto";

/** No look-alike characters (0/O, 1/I/L). 31 symbols, 8 of them: about 40 bits. */
export const PAIRING_CODE_ALPHABET = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
export const PAIRING_CODE_LENGTH = 8;
export const PAIRING_TTL_MS = 5 * 60_000;
export const PAIRING_MAX_FAILURES_PER_SOURCE = 5;
export const PAIRING_MAX_FAILURES_TOTAL = 20;
export const LOCKOUT_MS = 10 * 60_000;
export const AUTH_FAILURE_WINDOW_MS = 10 * 60_000;
export const AUTH_MAX_FAILURES_PER_SOURCE = 10;
export const REQUESTS_PER_SECOND = 40;
export const REQUEST_BURST = 80;
const MAX_TRACKED_SOURCES = 1_024;
const TOKEN_PREFIX = "orv1";

export interface PairingSessionView {
  code: string;
  expiresAt: number;
  scopes?: string[];
  linkCeiling?: "full" | "limited" | "read";
}

export type PairingAttempt =
  | { ok: true; /** The grant chosen when pairing opened; absent means every permission. */ scopes?: string[]; /** Set when this session links an environment, up to this access. */ linkCeiling?: "full" | "limited" | "read" }
  | { ok: false; reason: "noSession" | "expired" | "wrong" | "locked" | "exhausted" };

export function createPairingCode(pick: (max: number) => number = randomInt): string {
  let code = "";
  for (let index = 0; index < PAIRING_CODE_LENGTH; index += 1) {
    code += PAIRING_CODE_ALPHABET[pick(PAIRING_CODE_ALPHABET.length)];
  }
  return code;
}

/** Upper case without spaces and dashes, so "abcd-efgh" and "ABCD EFGH" are the same code. */
export function normalizePairingCode(code: string): string {
  return code.toUpperCase().replace(/[\s-]+/gu, "");
}

export function formatPairingCode(code: string): string {
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

function sameText(left: string, right: string): boolean {
  const a = createHash("sha256").update(left).digest();
  const b = createHash("sha256").update(right).digest();
  return timingSafeEqual(a, b);
}

/** Keeps a map bounded by dropping the oldest entries. */
function bound<V>(map: Map<string, V>): void {
  while (map.size > MAX_TRACKED_SOURCES) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) return;
    map.delete(oldest);
  }
}

/** One pairing session at a time, single use, with per-source and total failure limits. */
export class RemoteControlPairing {
  private session: { code: string; expiresAt: number; failures: Map<string, number>; total: number; scopes?: string[]; linkCeiling?: "full" | "limited" | "read" } | null =
    null;
  private readonly lockedUntil = new Map<string, number>();
  /** Why the last session ended early, for Settings. */
  endedReason: string | null = null;

  constructor(private readonly pickCode: () => string = () => createPairingCode()) {}

  start(now: number, scopes?: string[], linkCeiling?: "full" | "limited" | "read"): PairingSessionView {
    this.session = { code: this.pickCode(), expiresAt: now + PAIRING_TTL_MS, failures: new Map(), total: 0, ...(scopes ? { scopes } : {}), ...(linkCeiling ? { linkCeiling } : {}) };
    this.endedReason = null;
    return { code: this.session.code, expiresAt: this.session.expiresAt, ...(scopes ? { scopes } : {}), ...(linkCeiling ? { linkCeiling } : {}) };
  }

  cancel(): void {
    this.session = null;
  }

  isLocked(source: string, now: number): boolean {
    const locked = this.lockedUntil.get(source);
    if (locked !== undefined && locked > now) return true;
    if (locked !== undefined) this.lockedUntil.delete(source);
    return false;
  }

  current(now: number): PairingSessionView | null {
    if (this.session && this.session.expiresAt <= now) {
      this.session = null;
      this.endedReason = "The pairing code expired.";
    }
    return this.session
      ? {
          code: this.session.code,
          expiresAt: this.session.expiresAt,
          ...(this.session.scopes ? { scopes: this.session.scopes } : {}),
          ...(this.session.linkCeiling ? { linkCeiling: this.session.linkCeiling } : {}),
        }
      : null;
  }

  attempt(code: string, source: string, now: number): PairingAttempt {
    const locked = this.lockedUntil.get(source);
    if (locked !== undefined && locked > now) return { ok: false, reason: "locked" };
    if (locked !== undefined) this.lockedUntil.delete(source);
    const session = this.session;
    if (!session) return { ok: false, reason: "noSession" };
    if (session.expiresAt <= now) {
      this.session = null;
      this.endedReason = "The pairing code expired.";
      return { ok: false, reason: "expired" };
    }
    if (sameText(normalizePairingCode(code), session.code)) {
      this.session = null;
      return { ok: true, ...(session.scopes ? { scopes: session.scopes } : {}), ...(session.linkCeiling ? { linkCeiling: session.linkCeiling } : {}) };
    }
    const failures = (session.failures.get(source) ?? 0) + 1;
    session.failures.set(source, failures);
    bound(session.failures);
    session.total += 1;
    if (failures >= PAIRING_MAX_FAILURES_PER_SOURCE) {
      this.lockedUntil.set(source, now + LOCKOUT_MS);
      bound(this.lockedUntil);
    }
    if (session.total >= PAIRING_MAX_FAILURES_TOTAL) {
      this.session = null;
      this.endedReason = "Pairing stopped after too many wrong codes.";
      return { ok: false, reason: "exhausted" };
    }
    return { ok: false, reason: failures >= PAIRING_MAX_FAILURES_PER_SOURCE ? "locked" : "wrong" };
  }
}

export interface IssuedDeviceToken {
  deviceId: string;
  token: string;
  tokenHash: string;
}

export function hashDeviceToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}

export function issueDeviceToken(
  random: { id: () => string; secret: () => Buffer } = {
    id: () => randomUUID(),
    secret: () => randomBytes(32),
  },
): IssuedDeviceToken {
  const deviceId = random.id();
  const token = `${TOKEN_PREFIX}.${deviceId}.${random.secret().toString("base64url")}`;
  return { deviceId, token, tokenHash: hashDeviceToken(token) };
}

/** The device id a token names, or null for anything that is not a well-formed token. */
export function parseDeviceToken(token: string): { deviceId: string } | null {
  const parts = token.split(".");
  if (parts.length !== 3 || parts[0] !== TOKEN_PREFIX) return null;
  const [, deviceId, secret] = parts as [string, string, string];
  if (!/^[0-9a-f-]{36}$/u.test(deviceId) || !/^[A-Za-z0-9_-]{43}$/u.test(secret)) return null;
  return { deviceId };
}

/** Finds the device a raw device token belongs to; the hash comparison is constant time. */
export function verifyRawDeviceToken<T extends { id: string; tokenHash: string }>(
  token: string,
  devices: readonly T[],
): T | null {
  const parsed = parseDeviceToken(token);
  if (!parsed) return null;
  const device = devices.find((candidate) => candidate.id === parsed.deviceId);
  if (!device || !/^[0-9a-f]{64}$/u.test(device.tokenHash)) return null;
  const expected = Buffer.from(device.tokenHash, "hex");
  const actual = Buffer.from(hashDeviceToken(token), "hex");
  return timingSafeEqual(expected, actual) ? device : null;
}

/** Finds the device a bearer token belongs to; the hash comparison is constant time. */
export function verifyDeviceToken<T extends { id: string; tokenHash: string }>(
  authorization: string | undefined,
  devices: readonly T[],
): T | null {
  const match = /^Bearer ([A-Za-z0-9._-]{1,200})$/u.exec(authorization?.trim() ?? "");
  if (!match?.[1]) return null;
  return verifyRawDeviceToken(match[1], devices);
}

/** Per-source request rate (token bucket) and failed-authentication lockout. */
export class RemoteControlRateLimiter {
  private readonly buckets = new Map<string, { tokens: number; at: number }>();
  private readonly authFailures = new Map<string, number[]>();
  private readonly authLockedUntil = new Map<string, number>();

  allowRequest(source: string, now: number): boolean {
    const bucket = this.buckets.get(source) ?? { tokens: REQUEST_BURST, at: now };
    const refilled = Math.min(REQUEST_BURST, bucket.tokens + ((now - bucket.at) / 1000) * REQUESTS_PER_SECOND);
    if (refilled < 1) {
      this.buckets.set(source, { tokens: refilled, at: now });
      return false;
    }
    this.buckets.delete(source);
    this.buckets.set(source, { tokens: refilled - 1, at: now });
    bound(this.buckets);
    return true;
  }

  isAuthLocked(source: string, now: number): boolean {
    const until = this.authLockedUntil.get(source);
    if (until === undefined) return false;
    if (until > now) return true;
    this.authLockedUntil.delete(source);
    return false;
  }

  recordAuthFailure(source: string, now: number): void {
    const recent = (this.authFailures.get(source) ?? []).filter((at) => at > now - AUTH_FAILURE_WINDOW_MS);
    recent.push(now);
    this.authFailures.delete(source);
    this.authFailures.set(source, recent);
    bound(this.authFailures);
    if (recent.length >= AUTH_MAX_FAILURES_PER_SOURCE) {
      this.authLockedUntil.set(source, now + LOCKOUT_MS);
      bound(this.authLockedUntil);
      this.authFailures.delete(source);
    }
  }
}
