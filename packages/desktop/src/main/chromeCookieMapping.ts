const CHROME_EPOCH_OFFSET_MICROSECONDS = 11_644_473_600_000_000n;
export const IMPORTED_SESSION_COOKIE_MAX_AGE_SECONDS = 400 * 24 * 60 * 60;

export interface ChromeCookieRow {
  host_key: string;
  name: string;
  path: string;
  expires_utc: bigint;
  is_secure: bigint;
  is_httponly: bigint;
  samesite: bigint;
  value: string;
  encrypted_value: Uint8Array;
  partition_key?: string | Uint8Array | null;
}

export function hasNonEmptyChromePartitionKey(
  partitionKey: string | Uint8Array | null | undefined,
): boolean {
  if (typeof partitionKey === "string") return partitionKey.trim().length > 0;
  if (partitionKey instanceof Uint8Array) return partitionKey.byteLength > 0;
  return false;
}

function toCookieExpirationDate(chromeTime: bigint, importedAt: number): number {
  if (chromeTime === 0n) {
    // Electron's session cookie handling is dropped on import; Chromium's maximum is retained.
    return importedAt + IMPORTED_SESSION_COOKIE_MAX_AGE_SECONDS;
  }
  return Number((chromeTime - CHROME_EPOCH_OFFSET_MICROSECONDS) / 1_000_000n);
}

function toSameSite(value: bigint): Electron.CookiesSetDetails["sameSite"] {
  if (value === 0n) return "no_restriction";
  if (value === 1n) return "lax";
  if (value === 2n) return "strict";
  return "unspecified";
}

export function toCookieDetails(
  row: ChromeCookieRow,
  value: string,
  importedAt: number,
): Electron.CookiesSetDetails {
  const host = row.host_key.replace(/^\./, "");
  const secure = row.is_secure === 1n;
  return {
    url: `${secure ? "https" : "http"}://${host}${row.path || "/"}`,
    name: row.name,
    value,
    ...(row.host_key.startsWith(".") ? { domain: row.host_key } : {}),
    path: row.path || "/",
    secure,
    httpOnly: row.is_httponly === 1n,
    sameSite: toSameSite(row.samesite),
    expirationDate: toCookieExpirationDate(row.expires_utc, importedAt),
  };
}
