/**
 * Sliding auto-renewal and RFC 9449 DPoP proof-of-possession verification for peer links and
 * direct client sessions (specs/peer-environments.md, "Sliding auto-renewal").
 *
 * Never extends revoked or expired grants, bounds absolute lifetime, checks a bounded JTI replay
 * cache, and never logs tokens or private keys.
 */
import {
  createHash,
  createPublicKey,
  sign as cryptoSign,
  timingSafeEqual,
  verify as cryptoVerify,
  type KeyObject,
  type webcrypto,
} from "node:crypto";
import {
  computeExplicitRenewal,
  computeSlidingRenewal,
  DPOP_RENEWAL_THRESHOLD_RATIO,
  DPOP_SESSION_MAX_LIFETIME_MS,
  DPOP_SESSION_TTL_MS,
  LINK_LIFETIME_MS,
  linkState,
  PEER_LINK_MAX_LIFETIME_MS,
  PEER_LINK_RENEWAL_THRESHOLD_RATIO,
  type SlidingRenewalDecision,
} from "@orvlet/shared/peer-environments";
import type { RemoteDeviceRecord } from "./remoteControlStore.js";

export const SESSION_EXPIRES_HEADER = "X-Orvlet-Session-Expires-At";
export const DPOP_PROOF_MAX_SKEW_MS = 60_000;
export const DPOP_REPLAY_TTL_MS = 5 * 60_000;
const MAX_REPLAY_ENTRIES = 4_096;

const PRIVATE_JWK_FIELDS = ["d", "p", "q", "dp", "dq", "qi", "oth", "k"] as const;

export interface ParsedAuthHeader {
  scheme: "bearer" | "dpop";
  token: string;
}

/** Parses `Authorization: Bearer <token>` or `Authorization: DPoP <token>`. */
export function parseAuthorizationHeader(authorization: string | undefined): ParsedAuthHeader | null {
  const trimmed = authorization?.trim() ?? "";
  const match = /^(Bearer|DPoP) ([A-Za-z0-9._-]{1,200})$/u.exec(trimmed);
  if (!match?.[1] || !match[2]) return null;
  return {
    scheme: match[1] === "DPoP" ? "dpop" : "bearer",
    token: match[2],
  };
}

/** RFC 7638 JWK thumbprint (base64url SHA-256) for ES256 (P-256) or EdDSA (Ed25519) public JWKs. */
export function computeJwkThumbprint(jwk: unknown): string | null {
  if (typeof jwk !== "object" || jwk === null) return null;
  const record = jwk as Record<string, unknown>;
  for (const forbidden of PRIVATE_JWK_FIELDS) {
    if (forbidden in record && record[forbidden] !== undefined) return null;
  }
  let canonical: string;
  if (record.kty === "EC") {
    if (record.crv !== "P-256" || typeof record.x !== "string" || typeof record.y !== "string") return null;
    canonical = JSON.stringify({ crv: record.crv, kty: "EC", x: record.x, y: record.y });
  } else if (record.kty === "OKP") {
    if (record.crv !== "Ed25519" || typeof record.x !== "string") return null;
    canonical = JSON.stringify({ crv: record.crv, kty: "OKP", x: record.x });
  } else {
    return null;
  }
  return createHash("sha256").update(canonical, "utf8").digest("base64url");
}

/** SHA-256 base64url access-token hash (`ath` claim per RFC 9449 §4.2). */
export function computeAccessTokenHash(token: string): string {
  return createHash("sha256").update(token, "ascii").digest("base64url");
}

function sameBase64Url(left: string, right: string): boolean {
  const a = createHash("sha256").update(left, "utf8").digest();
  const b = createHash("sha256").update(right, "utf8").digest();
  return timingSafeEqual(a, b);
}

/** Bounded in-memory replay cache for DPoP proof `jti` values keyed by `(jkt, jti)`. */
export class DpopReplayCache {
  private readonly seen = new Map<string, number>();

  /** Synchronously records `(jkt, jti)` if fresh; returns `false` on replay. */
  consume(jkt: string, jti: string, now: number): boolean {
    const key = `${jkt}:${jti}`;
    const existing = this.seen.get(key);
    if (existing !== undefined && existing > now) return false;
    this.seen.delete(key);
    this.seen.set(key, now + DPOP_REPLAY_TTL_MS);
    if (this.seen.size > MAX_REPLAY_ENTRIES) {
      for (const [entryKey, expiresAt] of this.seen) {
        if (expiresAt <= now || this.seen.size > MAX_REPLAY_ENTRIES) {
          this.seen.delete(entryKey);
        }
        if (this.seen.size <= MAX_REPLAY_ENTRIES) break;
      }
    }
    return true;
  }

  clear(): void {
    this.seen.clear();
  }
}

const DPOP_LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

function normalizeHtu(raw: string): string | null {
  try {
    const parsed = new URL(raw);
    const hostname = parsed.hostname.toLowerCase();
    const loopback = DPOP_LOOPBACK_HOSTS.has(hostname);
    if (parsed.protocol !== "https:" && !(parsed.protocol === "http:" && loopback)) return null;
    return `${parsed.protocol}//${parsed.host.toLowerCase()}${parsed.pathname}`;
  } catch {
    return null;
  }
}

export type DpopVerifyResult =
  | { ok: true; jkt: string; jti: string }
  | { ok: false; reason: string };

/** Verifies an RFC 9449 DPoP proof JWS (`typ: dpop+jwt`, ES256/EdDSA, htm/htu/iat/jti/ath). */
export function verifyDpopProof(input: {
  proof: string | undefined;
  method: string;
  url: string;
  now: number;
  accessToken?: string | undefined;
  expectedJkt?: string | undefined;
  replayCache: DpopReplayCache;
}): DpopVerifyResult {
  const raw = input.proof?.trim();
  if (!raw || raw.length > 4_096) return { ok: false, reason: "Missing or oversized DPoP proof." };
  const parts = raw.split(".");
  if (parts.length !== 3) return { ok: false, reason: "Malformed DPoP proof." };
  const [encodedHeader, encodedPayload, encodedSig] = parts as [string, string, string];
  if (!encodedHeader || !encodedPayload || !encodedSig) return { ok: false, reason: "Malformed DPoP proof." };

  let header: Record<string, unknown>;
  let payload: Record<string, unknown>;
  try {
    header = JSON.parse(Buffer.from(encodedHeader, "base64url").toString("utf8")) as Record<string, unknown>;
    payload = JSON.parse(Buffer.from(encodedPayload, "base64url").toString("utf8")) as Record<string, unknown>;
  } catch {
    return { ok: false, reason: "Invalid DPoP proof JSON." };
  }

  if (header.typ !== "dpop+jwt") return { ok: false, reason: "Invalid DPoP proof typ." };
  const alg = header.alg;
  if (alg !== "ES256" && alg !== "EdDSA") return { ok: false, reason: "Unsupported DPoP algorithm." };

  const jkt = computeJwkThumbprint(header.jwk);
  if (!jkt) return { ok: false, reason: "Invalid DPoP public key." };
  if (input.expectedJkt && !sameBase64Url(jkt, input.expectedJkt)) {
    return { ok: false, reason: "DPoP proof key does not match this session." };
  }

  let publicKey: KeyObject;
  try {
    publicKey = createPublicKey({ key: header.jwk as webcrypto.JsonWebKey, format: "jwk" });
  } catch {
    return { ok: false, reason: "Unusable DPoP public key." };
  }

  const signingInput = Buffer.from(`${encodedHeader}.${encodedPayload}`, "ascii");
  const signature = Buffer.from(encodedSig, "base64url");
  const verified =
    alg === "ES256"
      ? cryptoVerify("sha256", signingInput, { key: publicKey, dsaEncoding: "ieee-p1363" }, signature)
      : cryptoVerify(null, signingInput, publicKey, signature);
  if (!verified) return { ok: false, reason: "Invalid DPoP signature." };

  if (typeof payload.htm !== "string" || payload.htm.toUpperCase() !== input.method.toUpperCase()) {
    return { ok: false, reason: "DPoP method mismatch." };
  }
  const expectedHtu = normalizeHtu(input.url);
  const actualHtu = typeof payload.htu === "string" ? normalizeHtu(payload.htu) : null;
  if (!expectedHtu || !actualHtu || expectedHtu !== actualHtu) {
    return { ok: false, reason: "DPoP target URL mismatch." };
  }
  if (typeof payload.iat !== "number" || !Number.isFinite(payload.iat)) {
    return { ok: false, reason: "DPoP iat missing." };
  }
  const iatMs = payload.iat * 1000;
  if (Math.abs(input.now - iatMs) > DPOP_PROOF_MAX_SKEW_MS) {
    return { ok: false, reason: "DPoP proof timestamp out of range." };
  }
  if (typeof payload.jti !== "string" || payload.jti.trim().length < 8 || payload.jti.length > 128) {
    return { ok: false, reason: "DPoP jti missing." };
  }
  if (input.accessToken !== undefined) {
    if (typeof payload.ath !== "string" || !sameBase64Url(payload.ath, computeAccessTokenHash(input.accessToken))) {
      return { ok: false, reason: "DPoP access-token hash mismatch." };
    }
  }
  if (!input.replayCache.consume(jkt, payload.jti, input.now)) {
    return { ok: false, reason: "DPoP proof replay detected." };
  }
  return { ok: true, jkt, jti: payload.jti };
}

/** Signs an RFC 9449 DPoP proof JWT (for direct DPoP clients and tests). */
export function createDpopProof(input: {
  privateKey: KeyObject;
  publicJwk: webcrypto.JsonWebKey;
  alg: "ES256" | "EdDSA";
  method: string;
  url: string;
  jti: string;
  iatSeconds: number;
  accessToken?: string | undefined;
}): string {
  const header = Buffer.from(JSON.stringify({ typ: "dpop+jwt", alg: input.alg, jwk: input.publicJwk })).toString("base64url");
  const payloadObj: Record<string, unknown> = {
    jti: input.jti,
    htm: input.method.toUpperCase(),
    htu: normalizeHtu(input.url) ?? input.url,
    iat: Math.floor(input.iatSeconds),
    ...(input.accessToken ? { ath: computeAccessTokenHash(input.accessToken) } : {}),
  };
  const payload = Buffer.from(JSON.stringify(payloadObj)).toString("base64url");
  const signingInput = Buffer.from(`${header}.${payload}`, "ascii");
  const sig =
    input.alg === "ES256"
      ? cryptoSign("sha256", signingInput, { key: input.privateKey, dsaEncoding: "ieee-p1363" })
      : cryptoSign(null, signingInput, input.privateKey);
  return `${header}.${payload}.${sig.toString("base64url")}`;
}

/** True when a peer link or DPoP-bound device session has reached or passed its expiry. */
export function isDeviceSessionExpired(device: RemoteDeviceRecord, now: number): boolean {
  if (device.link) {
    const expiresAt = device.link.expiresAt ?? device.pairedAt + LINK_LIFETIME_MS;
    if (linkState({ createdAt: device.pairedAt, expiresAt }, now) === "expired") return true;
  }
  if (device.dpop) {
    if (now >= device.dpop.expiresAt) return true;
  }
  return false;
}

export type DeviceRenewalCheck =
  | { renewable: false }
  | { renewable: true; kind: "link" | "dpop"; decision: SlidingRenewalDecision };

/** Evaluates sliding (or explicit) auto-renewal for a linked peer or DPoP direct client device. */
export function evaluateDeviceRenewal(
  device: RemoteDeviceRecord,
  now: number,
  options: { explicit?: boolean; revoked?: boolean } = {},
): DeviceRenewalCheck {
  if (device.link) {
    const expiresAt = device.link.expiresAt ?? device.pairedAt + LINK_LIFETIME_MS;
    const base = {
      createdAt: device.pairedAt,
      expiresAt,
      maxExpiresAt: device.link.maxExpiresAt,
      windowMs: LINK_LIFETIME_MS,
      maxLifetimeMs: PEER_LINK_MAX_LIFETIME_MS,
      revoked: options.revoked,
      now,
    };
    const decision = options.explicit
      ? computeExplicitRenewal(base)
      : computeSlidingRenewal({ ...base, thresholdRatio: PEER_LINK_RENEWAL_THRESHOLD_RATIO });
    return { renewable: true, kind: "link", decision };
  }
  if (device.dpop) {
    const base = {
      createdAt: device.pairedAt,
      expiresAt: device.dpop.expiresAt,
      maxExpiresAt: device.dpop.maxExpiresAt,
      windowMs: DPOP_SESSION_TTL_MS,
      maxLifetimeMs: DPOP_SESSION_MAX_LIFETIME_MS,
      revoked: options.revoked,
      now,
    };
    const decision = options.explicit
      ? computeExplicitRenewal(base)
      : computeSlidingRenewal({ ...base, thresholdRatio: DPOP_RENEWAL_THRESHOLD_RATIO });
    return { renewable: true, kind: "dpop", decision };
  }
  return { renewable: false };
}

/** Current session expiry metadata for `/api/v1/session` and `X-Orvlet-Session-Expires-At`. */
export function deviceSessionExpiryView(device: RemoteDeviceRecord): { expiresAt: number; maxExpiresAt: number; renewedAt?: number } | null {
  if (device.link) {
    return {
      expiresAt: device.link.expiresAt ?? device.pairedAt + LINK_LIFETIME_MS,
      maxExpiresAt: device.link.maxExpiresAt ?? device.pairedAt + PEER_LINK_MAX_LIFETIME_MS,
      ...(device.link.renewedAt !== undefined ? { renewedAt: device.link.renewedAt } : {}),
    };
  }
  if (device.dpop) {
    return {
      expiresAt: device.dpop.expiresAt,
      maxExpiresAt: device.dpop.maxExpiresAt,
      ...(device.dpop.renewedAt !== undefined ? { renewedAt: device.dpop.renewedAt } : {}),
    };
  }
  return null;
}
