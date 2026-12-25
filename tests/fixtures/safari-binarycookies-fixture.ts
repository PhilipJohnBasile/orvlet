// Synthetic Safari Cookies.binarycookies builder for tests (row 3215).
// Never reads real browser data; generates deterministic binary fixtures in-memory or on disk.

const MAC_CF_ABSOLUTE_TIME_EPOCH_OFFSET_SECONDS = 978_307_200;
const SAFARI_PAGE_MAGIC_BE = 0x00000100;
const SAFARI_COOKIE_HEADER_BYTES = 56;

export interface SyntheticSafariCookieInput {
  domain: string;
  name: string;
  path: string;
  value: string;
  secure?: boolean;
  httpOnly?: boolean;
  /** Unix timestamp in seconds; non-positive / omitted encodes CFAbsoluteTime = 0 (expired tombstone). */
  expirationUnixSeconds?: number | null;
  /** Explicit CFAbsoluteTime seconds since 2001-01-01 UTC (overrides expirationUnixSeconds when set). */
  cfExpirationSeconds?: number;
}

function encodeCookieRecord(cookie: SyntheticSafariCookieInput): Buffer {
  const urlBytes = Buffer.from(`${cookie.domain}\0`, "utf8");
  const nameBytes = Buffer.from(`${cookie.name}\0`, "utf8");
  const pathBytes = Buffer.from(`${cookie.path}\0`, "utf8");
  const valueBytes = Buffer.from(`${cookie.value}\0`, "utf8");

  const urlOffset = SAFARI_COOKIE_HEADER_BYTES;
  const nameOffset = urlOffset + urlBytes.length;
  const pathOffset = nameOffset + nameBytes.length;
  const valueOffset = pathOffset + pathBytes.length;
  const recordSize = valueOffset + valueBytes.length;

  const header = Buffer.alloc(SAFARI_COOKIE_HEADER_BYTES, 0);
  header.writeUInt32LE(recordSize, 0);
  const flags = (cookie.secure ? 0x1 : 0) | (cookie.httpOnly ? 0x4 : 0);
  header.writeUInt32LE(flags, 8);
  header.writeUInt32LE(urlOffset, 16);
  header.writeUInt32LE(nameOffset, 20);
  header.writeUInt32LE(pathOffset, 24);
  header.writeUInt32LE(valueOffset, 28);

  const cfExpiration =
    cookie.cfExpirationSeconds !== undefined
      ? cookie.cfExpirationSeconds
      : cookie.expirationUnixSeconds !== undefined && cookie.expirationUnixSeconds !== null
        ? cookie.expirationUnixSeconds - MAC_CF_ABSOLUTE_TIME_EPOCH_OFFSET_SECONDS
        : 0;
  header.writeDoubleLE(cfExpiration, 40);
  header.writeDoubleLE(750_000_000, 48);

  return Buffer.concat([header, urlBytes, nameBytes, pathBytes, valueBytes]);
}

function encodeCookiePage(cookies: ReadonlyArray<SyntheticSafariCookieInput>): Buffer {
  const records = cookies.map(encodeCookieRecord);
  const headerAndOffsetsSize = 8 + records.length * 4 + 4;
  const pageHeader = Buffer.alloc(headerAndOffsetsSize, 0);
  pageHeader.writeUInt32BE(SAFARI_PAGE_MAGIC_BE, 0);
  pageHeader.writeUInt32LE(records.length, 4);

  let nextOffset = headerAndOffsetsSize;
  for (let index = 0; index < records.length; index += 1) {
    pageHeader.writeUInt32LE(nextOffset, 8 + index * 4);
    nextOffset += records[index]!.length;
  }

  return Buffer.concat([pageHeader, ...records]);
}

export function encodeSafariBinaryCookies(
  pages: ReadonlyArray<ReadonlyArray<SyntheticSafariCookieInput>>,
): Buffer {
  const encodedPages = pages.map(encodeCookiePage);
  const fileHeader = Buffer.alloc(8 + encodedPages.length * 4, 0);
  fileHeader.write("cook", 0, 4, "ascii");
  fileHeader.writeUInt32BE(encodedPages.length, 4);
  for (let index = 0; index < encodedPages.length; index += 1) {
    fileHeader.writeUInt32BE(encodedPages[index]!.length, 8 + index * 4);
  }
  // Real Safari Cookies.binarycookies files end with a 4-byte checksum + 8-byte trailer + bplist00 policy dictionary.
  const trailer = Buffer.concat([
    Buffer.from([0x00, 0x00, 0x00, 0x00]),
    Buffer.from([0x07, 0x17, 0x20, 0x05, 0x00, 0x00, 0x00, 0x08]),
    Buffer.from("bplist00", "ascii"),
  ]);
  return Buffer.concat([fileHeader, ...encodedPages, trailer]);
}

export const DEFAULT_SYNTHETIC_SAFARI_PAGES: ReadonlyArray<
  ReadonlyArray<SyntheticSafariCookieInput>
> = [
  [
    {
      domain: ".example.test",
      name: "safari_session",
      path: "/",
      value: "safari-secret-token",
      secure: true,
      httpOnly: true,
      expirationUnixSeconds: 2_100_000_000,
    },
    {
      domain: "expired.example.test",
      name: "stale_cookie",
      path: "/",
      value: "expired-value",
      secure: true,
      httpOnly: false,
      expirationUnixSeconds: 1_500_000_000,
    },
  ],
  [
    {
      domain: "app.example.test",
      name: "ui_mode",
      path: "/workspace",
      value: "compact",
      secure: false,
      httpOnly: false,
      expirationUnixSeconds: 2_050_000_000,
    },
  ],
];
