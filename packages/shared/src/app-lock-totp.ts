// Optional second factor for the local app lock (specs/app-lock-totp.md, row 3238): RFC 6238 time-based
// one-time codes and single-use backup codes. Pure and Electron-free: the same code runs in Main and in tests.
// Nothing here talks to a network or an account. The secret and the backup-code hashes are sealed by Main.
import { createHmac, randomBytes, scryptSync, timingSafeEqual } from "node:crypto";

export const TOTP_STEP_SECONDS = 30;
export const TOTP_DIGITS = 6;
/** Accepted clock drift: one step either side of now. */
export const TOTP_WINDOW_STEPS = 1;
export const TOTP_SECRET_BYTES = 20;
export const BACKUP_CODE_COUNT = 10;
export const BACKUP_CODE_LENGTH = 10;
export const TOTP_MAX_FAILURES_BEFORE_LOCKOUT = 5;
export const TOTP_LOCKOUT_MS = 30_000;

const BASE32 = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
/** Backup codes avoid 0/1/i/l/o so they can be read aloud and typed. */
const BACKUP_ALPHABET = "abcdefghjkmnpqrstuvwxyz23456789";

export function base32Encode(bytes: Uint8Array): string {
  let bits = 0;
  let value = 0;
  let out = "";
  for (const byte of bytes) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) {
      out += BASE32[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) out += BASE32[(value << (5 - bits)) & 31];
  return out;
}

export function base32Decode(text: string): Uint8Array | null {
  const clean = text.replace(/[\s=-]/gu, "").toUpperCase();
  if (clean.length === 0) return null;
  let bits = 0;
  let value = 0;
  const out: number[] = [];
  for (const char of clean) {
    const index = BASE32.indexOf(char);
    if (index < 0) return null;
    value = (value << 5) | index;
    bits += 5;
    if (bits >= 8) {
      out.push((value >>> (bits - 8)) & 255);
      bits -= 8;
    }
  }
  return Uint8Array.from(out);
}

export function generateTotpSecret(random: (bytes: number) => Buffer = randomBytes): string {
  return base32Encode(random(TOTP_SECRET_BYTES));
}

/** The RFC 4226 code for one counter value. */
export function hotp(secretBase32: string, counter: number, digits = TOTP_DIGITS): string {
  const key = base32Decode(secretBase32);
  if (!key) throw new Error("The secret is not valid base32.");
  const buffer = Buffer.alloc(8);
  buffer.writeBigUInt64BE(BigInt(counter));
  const hmac = createHmac("sha1", key).update(buffer).digest();
  const offset = hmac[hmac.length - 1]! & 0x0f;
  const binary = ((hmac[offset]! & 0x7f) << 24) | (hmac[offset + 1]! << 16) | (hmac[offset + 2]! << 8) | hmac[offset + 3]!;
  return String(binary % 10 ** digits).padStart(digits, "0");
}

export function totpStep(nowMs: number): number {
  return Math.floor(nowMs / 1000 / TOTP_STEP_SECONDS);
}

export function totpCode(secretBase32: string, nowMs: number): string {
  return hotp(secretBase32, totpStep(nowMs));
}

/** The step a code matches within the drift window, or null. Compares every step so timing does not leak which. */
export function matchTotpStep(secretBase32: string, code: string, nowMs: number): number | null {
  const digits = code.replace(/\s/gu, "");
  if (!/^\d{6}$/u.test(digits)) return null;
  const current = totpStep(nowMs);
  let matched: number | null = null;
  for (let offset = -TOTP_WINDOW_STEPS; offset <= TOTP_WINDOW_STEPS; offset += 1) {
    const expected = Buffer.from(hotp(secretBase32, current + offset));
    if (timingSafeEqual(expected, Buffer.from(digits)) && matched === null) matched = current + offset;
  }
  return matched;
}

/** `otpauth://` URI authenticator apps read from a QR code. The label names the app, never a person or account. */
export function totpUri(secretBase32: string, label = "Orvlet app lock", issuer = "Orvlet"): string {
  const encoded = encodeURIComponent(`${issuer}:${label}`);
  return `otpauth://totp/${encoded}?secret=${secretBase32}&issuer=${encodeURIComponent(issuer)}&algorithm=SHA1&digits=${TOTP_DIGITS}&period=${TOTP_STEP_SECONDS}`;
}

export function groupBase32(secret: string): string {
  return secret.replace(/(.{4})/gu, "$1 ").trim();
}

export interface BackupCodeSet {
  /** Shown to the user once. */
  codes: string[];
  /** What is stored: salted scrypt hashes, never the codes. */
  hashes: string[];
}

export function normalizeBackupCode(code: string): string {
  return code.toLowerCase().replace(/[\s-]/gu, "");
}

export function formatBackupCode(code: string): string {
  return `${code.slice(0, 5)}-${code.slice(5)}`;
}

function hashBackupCode(code: string, salt: Buffer): string {
  return `${salt.toString("hex")}:${scryptSync(normalizeBackupCode(code), salt, 32).toString("hex")}`;
}

export function generateBackupCodes(random: (bytes: number) => Buffer = randomBytes): BackupCodeSet {
  const codes: string[] = [];
  for (let i = 0; i < BACKUP_CODE_COUNT; i += 1) {
    const bytes = random(BACKUP_CODE_LENGTH);
    let code = "";
    for (let j = 0; j < BACKUP_CODE_LENGTH; j += 1) code += BACKUP_ALPHABET[bytes[j]! % BACKUP_ALPHABET.length];
    codes.push(formatBackupCode(code));
  }
  return { codes, hashes: codes.map((code) => hashBackupCode(code, random(16))) };
}

/** Index of the stored hash this code matches, or -1. Checks every hash. */
export function matchBackupCode(hashes: readonly string[], code: string): number {
  const normalized = normalizeBackupCode(code);
  if (normalized.length !== BACKUP_CODE_LENGTH) return -1;
  let found = -1;
  hashes.forEach((stored, index) => {
    const [saltHex, hashHex] = stored.split(":");
    if (!saltHex || !hashHex) return;
    const actual = scryptSync(normalized, Buffer.from(saltHex, "hex"), 32);
    const expected = Buffer.from(hashHex, "hex");
    if (expected.length === actual.length && timingSafeEqual(actual, expected) && found < 0) found = index;
  });
  return found;
}
