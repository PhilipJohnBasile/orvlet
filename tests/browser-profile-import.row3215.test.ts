// Run with: pnpm exec tsx --test tests/browser-profile-import.row3215.test.ts
// Row 3215 (specs/browser-use.md, "Browser profile import"): one-time cookie import from Safari
// (Cookies.binarycookies), Firefox (profiles.ini + cookies.sqlite), and Chromium (with non-empty
// partition_key / top_frame_site_key skipped in SQL before reading values and counted), plus
// runtime-validated Privacy & Security pane IPC, macOS Full Disk Access EPERM/EACCES classification,
// and explicit Windows / Linux platform refusals. Uses synthetic fixtures only; never reads real browser data.
import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { registerHooks } from "node:module";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { fileURLToPath } from "node:url";
import {
  MACOS_PRIVACY_FILES_AND_FOLDERS_URL,
  MACOS_PRIVACY_FULL_DISK_ACCESS_URL,
  openPrivacyAndSecuritySettingsRequestSchema,
  resolveMacPrivacySettingsUrl,
  type OpenPrivacyAndSecuritySettingsRequest,
} from "../packages/shared/src/attachment-privacy.ts";
import {
  PlatformChannels,
  type PlatformChannelMap,
} from "../packages/shared/src/channels.ts";

registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return {
        url: [
          "data:text/javascript,",
          "export const BrowserWindow = class {};",
          "export const session = {};",
          "export const app = { getPath: () => '/tmp', isPackaged: false };",
          "export const dialog = {};",
          "export const ipcMain = { handle: () => undefined, on: () => undefined };",
          "export const nativeTheme = { shouldUseDarkColors: false, on: () => undefined };",
          "export const shell = { openExternal: async () => undefined };",
          "export const Menu = { buildFromTemplate: () => ({}) };",
          "export const clipboard = {};",
          "export const nativeImage = { createFromPath: () => ({}) };",
          "export const screen = { getPrimaryDisplay: () => ({ workAreaSize: { width: 1280, height: 800 } }) };",
          "export const systemPreferences = {};",
          "export const powerMonitor = { on: () => undefined };",
          "export default {};",
        ].join(" "),
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});

const { importChromeCookies, readChromeCookies } = await import(
  "../packages/desktop/src/main/chromeCookieManager.ts"
);
const { importSafariCookies, parseSafariBinaryCookies } = await import(
  "../packages/desktop/src/main/safariCookieManager.ts"
);
const { importFirefoxCookies, readFirefoxCookieSnapshot } = await import(
  "../packages/desktop/src/main/firefoxCookieManager.ts"
);
const { importChromeBrowserData } = await import(
  "../packages/desktop/src/main/browserDataManager.ts"
);
const { handleOpenPrivacyAndSecuritySettings } = await import(
  "../packages/desktop/src/main/desktopMainIpcHelpers.ts"
);

const COMMITTED_SAFARI_FIXTURE = fileURLToPath(
  new URL("./fixtures/safari-cookies.binarycookies", import.meta.url),
);
const CHROME_SECRET = "synthetic-safe-storage-secret";
const CHROME_EPOCH_OFFSET_MICROSECONDS = 11_644_473_600_000_000n;
const logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function encryptChromeV10(value: string, hostKey: string): Buffer {
  const key = pbkdf2Sync(CHROME_SECRET, "saltysalt", 1003, 16, "sha1");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  const plain = Buffer.concat([
    createHash("sha256").update(hostKey).digest(),
    Buffer.from(value, "utf8"),
  ]);
  return Buffer.concat([Buffer.from("v10"), cipher.update(plain), cipher.final()]);
}

function recordingSession() {
  const cookies: Electron.CookiesSetDetails[] = [];
  const calls: string[] = [];
  return {
    cookies,
    calls,
    session: {
      clearCache: async () => void calls.push("clearCache"),
      clearStorageData: async () => void calls.push("clearStorageData"),
      cookies: {
        set: async (details: Electron.CookiesSetDetails) => void cookies.push(details),
        flushStore: async () => void calls.push("flushStore"),
      },
    },
  };
}

async function seedFirefoxCookiesDb(
  cookieDbPath: string,
  cookieName = "ff_session",
  cookieValue = "ff-token-1",
) {
  const db = new DatabaseSync(cookieDbPath);
  db.exec(
    "CREATE TABLE moz_cookies (id INTEGER PRIMARY KEY, originAttributes TEXT NOT NULL DEFAULT '', name TEXT, value TEXT, host TEXT, path TEXT, expiry INTEGER, isSecure INTEGER, isHttpOnly INTEGER, sameSite INTEGER)",
  );
  const insert = db.prepare(
    "INSERT INTO moz_cookies (originAttributes, name, value, host, path, expiry, isSecure, isHttpOnly, sameSite) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
  );
  insert.run("", cookieName, cookieValue, ".example.test", "/", 2_000_000_000, 1, 1, 1);
  // Firefox builds that store expiry in milliseconds are normalized to seconds.
  insert.run("", "ff_pref", "sidebar", "notes.example.test", "/app", 2_000_000_000_000, 0, 0, 2);
  // Expired cookie is skipped without counting as partitioned.
  insert.run("", "ff_expired", "old", ".example.test", "/", 1_500_000_000, 1, 0, 0);
  // CHIPS / Total Cookie Protection partitioned cookie is skipped before reading value and counted in partitionedSkipped.
  insert.run(
    "^partitionKey=(https,embed.example.test)",
    "ff_chips",
    "PARTITIONED_FF_SECRET_NEVER_READ",
    ".tracker.example.test",
    "/",
    2_000_000_000,
    1,
    1,
    256,
  );
  db.close();
}

async function createFirefoxRoot(options?: { ambiguous?: boolean; linuxLayout?: boolean }) {
  const home = await mkdtemp(join(tmpdir(), "orvlet-ff-fixture-"));
  const ffRoot = options?.linuxLayout
    ? join(home, ".mozilla", "firefox")
    : join(home, "Library", "Application Support", "Firefox");
  const profileRel = "Profiles/synth123.default-release";
  const profileDir = join(ffRoot, profileRel);
  await mkdir(profileDir, { recursive: true });

  if (options?.ambiguous) {
    const secondDir = join(ffRoot, "Profiles/other456.dev");
    await mkdir(secondDir, { recursive: true });
    await seedFirefoxCookiesDb(join(secondDir, "cookies.sqlite"), "ff_second", "tok-2");
    await writeFile(
      join(ffRoot, "profiles.ini"),
      [
        "[Profile0]",
        "Name=first",
        "IsRelative=1",
        `Path=${profileRel}`,
        "",
        "[Profile1]",
        "Name=second",
        "IsRelative=1",
        "Path=Profiles/other456.dev",
        "",
      ].join("\n"),
      "utf8",
    );
  } else {
    await writeFile(
      join(ffRoot, "profiles.ini"),
      [
        "[Install4F96D1932A9F858E]",
        `Default=${profileRel}`,
        "Locked=1",
        "",
        "[Profile0]",
        "Name=default-release",
        "IsRelative=1",
        `Path=${profileRel}`,
        "",
      ].join("\n"),
      "utf8",
    );
  }

  await seedFirefoxCookiesDb(join(profileDir, "cookies.sqlite"));
  return { home, ffRoot, profileDir };
}

test("Safari binarycookies fixture imports multi-page cookies, skips expired records, and maps flags", async () => {
  const target = recordingSession();
  const result = await importChromeBrowserData({
    source: "safari",
    safariCookieFilePath: COMMITTED_SAFARI_FIXTURE,
    platform: "darwin",
    logger,
    targetSession: target.session,
  });

  assert.equal(result.success, true);
  assert.equal(result.source, "safari");
  assert.deepEqual(result.cookies, {
    imported: 2,
    skipped: 1,
    failed: 0,
    partitionedSkipped: 0,
  });
  assert.deepEqual(result.localStorage, {
    originsImported: 0,
    entriesImported: 0,
    originsSkipped: 0,
    originsFailed: 0,
  });
  assert.ok(target.calls.includes("flushStore"));

  const byName = new Map(target.cookies.map((cookie) => [cookie.name, cookie]));
  const safariSession = byName.get("safari_session")!;
  assert.equal(safariSession.url, "https://example.test/");
  assert.equal(safariSession.value, "safari-secret-token");
  assert.equal(safariSession.domain, ".example.test");
  assert.equal(safariSession.secure, true);
  assert.equal(safariSession.httpOnly, true);
  assert.equal(safariSession.sameSite, "unspecified");
  assert.equal(safariSession.expirationDate, 2_100_000_000);

  const uiMode = byName.get("ui_mode")!;
  assert.equal(uiMode.url, "http://app.example.test/workspace");
  assert.equal(uiMode.value, "compact");
  assert.equal(uiMode.domain, undefined, "host-only Safari cookie stays host-only");
  assert.equal(uiMode.secure, false);
  assert.equal(uiMode.httpOnly, false);
  assert.equal(uiMode.sameSite, "unspecified");
  assert.equal(uiMode.expirationDate, 2_050_000_000);
  assert.equal(
    byName.has("stale_cookie"),
    false,
    "expired Safari cookie is skipped",
  );
});

test("Safari independent BinaryCookies byte vector skips CFAbsoluteTime <= 0 and 1970 Unix-epoch tombstones and rejects header string offsets", async () => {
  // Hand-assembled Apple BinaryCookies byte vector (independent of encodeSafariBinaryCookies):
  // - File header (12 B): "cook" (636f6f6b), 1 page BE (00000001), page size 312 B BE (00000138)
  // - Page header (28 B): magic 00000100, count 4 LE (04000000), offsets 28/99/170/241 LE, footer 00000000
  // - Four 71-byte (0x47) records with strings at 56 ("a.test\0"), 63 ("cN\0"), 66 ("/\0"), 68 ("vN\0"):
  //   c1: CFAbsoluteTime = +1_073_741_824.0 (000000000000d041) -> Unix 2_052_049_024 (valid future)
  //   c2: CFAbsoluteTime = 0.0              (0000000000000000) -> 2001-01-01 / non-positive tombstone (must skip)
  //   c3: CFAbsoluteTime = -978_307_200.0   (00000040e427cdc1) -> 1970-01-01 Unix-epoch deletion tombstone (must skip)
  //   c4: CFAbsoluteTime = -1.0             (000000000000f0bf) -> negative CFAbsoluteTime (must skip)
  const independentHexVector = [
    "636f6f6b0000000100000138",
    "00000100040000001c00000063000000aa000000f100000000000000",
    // Record 0 (c1, Secure|HttpOnly = 0x05, CFAbsoluteTime = +2^30)
    "47000000000000000500000000000000380000003f00000042000000440000000000000000000000000000000000d041000000000000c041",
    "612e74657374006331002f00763100",
    // Record 1 (c2, CFAbsoluteTime = 0.0)
    "47000000000000000100000000000000380000003f000000420000004400000000000000000000000000000000000000000000000000c041",
    "612e74657374006332002f00763200",
    // Record 2 (c3, CFAbsoluteTime = -978_307_200.0 -> Unix 0 deletion tombstone)
    "47000000000000000100000000000000380000003f0000004200000044000000000000000000000000000040e427cdc1000000000000c041",
    "612e74657374006333002f00763300",
    // Record 3 (c4, CFAbsoluteTime = -1.0)
    "47000000000000000100000000000000380000003f00000042000000440000000000000000000000000000000000f0bf000000000000c041",
    "612e74657374006334002f00763400",
    // Checksum + binarycookies trailer
    "000000000717200500000008",
  ].join("");

  const importedAt = 1_750_000_000;
  const parsed = parseSafariBinaryCookies(Buffer.from(independentHexVector, "hex"), importedAt);
  assert.equal(parsed.rowCount, 4);
  assert.equal(parsed.skipped, 3);
  assert.equal(parsed.details.length, 1);
  assert.deepEqual(parsed.details[0], {
    url: "https://a.test/",
    name: "c1",
    value: "v1",
    path: "/",
    secure: true,
    httpOnly: true,
    sameSite: "unspecified",
    expirationDate: 2_052_049_024,
  });

  // String offset pointing below the 56-byte record header (offset 32 inside the header) must be rejected.
  const singleRecordHex = [
    "636f6f6b0000000100000057",
    "00000100010000001000000000000000",
    "47000000000000000100000000000000380000003f00000042000000440000000000000000000000000000000000d041000000000000c041",
    "612e74657374006331002f00763100",
    "000000000717200500000008",
  ].join("");
  const badHeaderStringOffset = Buffer.from(singleRecordHex, "hex");
  // Record starts at file byte 12 + 16 = 28; valueOffset sits at record byte 28 -> file byte 56.
  badHeaderStringOffset.writeUInt32LE(32, 28 + 28);
  assert.throws(
    () => parseSafariBinaryCookies(badHeaderStringOffset, importedAt),
    /safari_binarycookies_offset_out_of_bounds/u,
  );
  const importRejected = await importSafariCookies({
    cookieFilePath: "/synthetic/Cookies.binarycookies",
    platform: "darwin",
    logger,
    readFileBytes: async () => badHeaderStringOffset,
    targetSession: recordingSession().session,
  });
  assert.equal(importRejected.error, "chrome_data_import_failed");

  // When hasPort = 1 (record byte 12), bytes 56..57 hold a uint16 port so string offsets < 58 are rejected.
  const badPortOverlap = Buffer.from(singleRecordHex, "hex");
  badPortOverlap.writeUInt32LE(1, 28 + 12);
  assert.throws(
    () => parseSafariBinaryCookies(badPortOverlap, importedAt),
    /safari_binarycookies_offset_out_of_bounds/u,
  );
});

test("Firefox profiles.ini + cookies.sqlite imports default profile on macOS/Linux and skips partitioned originAttributes without reading value", async () => {
  const macFixture = await createFirefoxRoot();
  const linuxFixture = await createFirefoxRoot({ linuxLayout: true });
  const ambiguousFixture = await createFirefoxRoot({ ambiguous: true });
  try {
    // Verify SQL reader excludes partitioned cookie values before returning rows.
    const snapshot = readFirefoxCookieSnapshot(join(macFixture.profileDir, "cookies.sqlite"));
    assert.equal(snapshot.totalRowCount, 4);
    assert.equal(snapshot.partitionedSkipped, 1);
    assert.equal(
      snapshot.rows.some((row) => row.value.includes("PARTITIONED_FF_SECRET_NEVER_READ")),
      false,
      "partitioned Firefox cookie value is filtered in SQL before reading value column",
    );

    const macTarget = recordingSession();
    const macResult = await importChromeBrowserData({
      source: "firefox",
      homeDir: macFixture.home,
      platform: "darwin",
      logger,
      targetSession: macTarget.session,
    });
    assert.equal(macResult.success, true);
    assert.equal(macResult.source, "firefox");
    assert.deepEqual(macResult.cookies, {
      imported: 2,
      skipped: 2,
      failed: 0,
      partitionedSkipped: 1,
    });
    const byName = new Map(macTarget.cookies.map((cookie) => [cookie.name, cookie]));
    assert.deepEqual(byName.get("ff_session"), {
      url: "https://example.test/",
      name: "ff_session",
      value: "ff-token-1",
      domain: ".example.test",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      expirationDate: 2_000_000_000,
    });
    const pref = byName.get("ff_pref")!;
    assert.equal(pref.url, "http://notes.example.test/app");
    assert.equal(pref.domain, undefined);
    assert.equal(pref.sameSite, "strict");
    assert.equal(pref.expirationDate, 2_000_000_000);
    assert.equal(byName.has("ff_chips"), false, "partitioned Firefox cookie is never imported");

    const linuxTarget = recordingSession();
    const linuxResult = await importFirefoxCookies({
      homeDir: linuxFixture.home,
      platform: "linux",
      env: {},
      logger,
      targetSession: linuxTarget.session,
    });
    assert.equal(linuxResult.databaseFound, false);
    assert.equal(linuxResult.error, "chrome_import_not_supported");
    assert.equal(linuxTarget.cookies.length, 0);

    const ambiguousResult = await importChromeBrowserData({
      source: "firefox",
      homeDir: ambiguousFixture.home,
      platform: "darwin",
      logger,
      targetSession: recordingSession().session,
    });
    assert.equal(ambiguousResult.success, false);
    assert.equal(ambiguousResult.error, "firefox_profile_ambiguous");
  } finally {
    await rm(macFixture.home, { recursive: true, force: true });
    await rm(linuxFixture.home, { recursive: true, force: true });
    await rm(ambiguousFixture.home, { recursive: true, force: true });
  }
});

test("Firefox discovery honors IsRelative=0, Linux Snap/Flatpak roots, and flags multi-Install or multi-root ambiguity", async () => {
  const scratch = await mkdtemp(join(tmpdir(), "orvlet-ff-roots-"));
  try {
    // 1. IsRelative=0 absolute profile path (referenced by both [Install*] and [Profile0]).
    const absHome = join(scratch, "abs-home");
    const absExternalProfile = join(scratch, "external-ff-profile");
    const absRoot = join(absHome, "Library", "Application Support", "Firefox");
    await mkdir(absRoot, { recursive: true });
    await mkdir(absExternalProfile, { recursive: true });
    await seedFirefoxCookiesDb(join(absExternalProfile, "cookies.sqlite"), "abs_cookie", "abs-ok");
    await writeFile(
      join(absRoot, "profiles.ini"),
      [
        "[Install1111111111111111]",
        `Default=${absExternalProfile}`,
        "",
        "[Profile0]",
        "Name=external",
        "IsRelative=0",
        `Path=${absExternalProfile}`,
        "Default=1",
        "",
      ].join("\n"),
      "utf8",
    );
    const absTarget = recordingSession();
    const absResult = await importFirefoxCookies({
      homeDir: absHome,
      platform: "darwin",
      logger,
      targetSession: absTarget.session,
    });
    assert.equal(absResult.error, undefined);
    assert.equal(absTarget.cookies.some((c) => c.name === "abs_cookie"), true);

    // 2. Multiple [Install*] sections pointing to distinct cookies.sqlite files must flag ambiguity.
    const multiInstallHome = join(scratch, "multi-install-home");
    const multiRoot = join(multiInstallHome, "Library", "Application Support", "Firefox");
    const pA = join(multiRoot, "Profiles", "a.release");
    const pB = join(multiRoot, "Profiles", "b.esr");
    await mkdir(pA, { recursive: true });
    await mkdir(pB, { recursive: true });
    await seedFirefoxCookiesDb(join(pA, "cookies.sqlite"), "cookie_a", "a");
    await seedFirefoxCookiesDb(join(pB, "cookies.sqlite"), "cookie_b", "b");
    await writeFile(
      join(multiRoot, "profiles.ini"),
      [
        "[InstallAAAA]",
        "Default=Profiles/a.release",
        "",
        "[InstallBBBB]",
        "Default=Profiles/b.esr",
        "",
        "[Profile0]",
        "Name=release",
        "IsRelative=1",
        "Path=Profiles/a.release",
        "",
        "[Profile1]",
        "Name=esr",
        "IsRelative=1",
        "Path=Profiles/b.esr",
        "",
      ].join("\n"),
      "utf8",
    );
    const multiInstallResult = await importFirefoxCookies({
      homeDir: multiInstallHome,
      platform: "darwin",
      logger,
      targetSession: recordingSession().session,
    });
    assert.equal(multiInstallResult.databaseFound, false);
    assert.equal(multiInstallResult.error, "firefox_profile_ambiguous");

    // 3. Non-macOS Linux hosts are explicitly refused for Firefox profile import (Apple Silicon macOS desktop only).
    const linuxRefused = await importFirefoxCookies({
      homeDir: scratch,
      platform: "linux",
      env: {},
      logger,
      targetSession: recordingSession().session,
    });
    assert.equal(linuxRefused.databaseFound, false);
    assert.equal(linuxRefused.error, "chrome_import_not_supported");
  } finally {
    await rm(scratch, { recursive: true, force: true });
  }
});

test("Chromium skips non-empty partition_key or top_frame_site_key via COALESCE (including migrated DBs with both columns) before reading values", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-chrome-partition-"));
  const profileWithPartitionKey = join(root, "Default");
  const profilePartitionedOnly = join(root, "PartitionedOnly");
  const profileLegacyTopFrame = join(root, "LegacyTopFrame");
  const profileMigratedBothColumns = join(root, "MigratedBothColumns");
  try {
    await mkdir(join(profileWithPartitionKey, "Network"), { recursive: true });
    const dbPath = join(profileWithPartitionKey, "Network", "Cookies");
    const db = new DatabaseSync(dbPath);
    db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
    db.exec("INSERT INTO meta VALUES ('version', '24')");
    db.exec(
      "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, value TEXT, encrypted_value BLOB, partition_key TEXT)",
    );
    const expires = BigInt(2_000_000_000) * 1_000_000n + CHROME_EPOCH_OFFSET_MICROSECONDS;
    const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)");
    insert.run(
      ".example.test",
      "unpartitioned_auth",
      "/",
      expires,
      1,
      1,
      1,
      "",
      encryptChromeV10("top-level-ok", ".example.test"),
      "",
    );
    const sentinelCiphertext = encryptChromeV10("PARTITIONED_CHROME_SECRET_1", ".example.test");
    insert.run(
      ".example.test",
      "chips_embed_1",
      "/",
      expires,
      1,
      1,
      0,
      "",
      sentinelCiphertext,
      "https://outer.example.test",
    );
    insert.run(
      ".cdn.example.test",
      "chips_embed_2",
      "/",
      expires,
      1,
      0,
      0,
      "PARTITIONED_CHROME_PLAINTEXT_NEVER_SELECTED",
      Buffer.alloc(0),
      "https://another.example.test",
    );
    db.close();

    // Direct reader check: partitioned values/ciphertexts are filtered in SQL before row materialization.
    const rawRead = await readChromeCookies(dbPath);
    assert.equal(rawRead.totalRowCount, 3);
    assert.equal(rawRead.partitionedSkipped, 2);
    assert.equal(rawRead.rows.length, 1);
    assert.equal(rawRead.rows[0]?.name, "unpartitioned_auth");
    assert.equal(
      rawRead.rows.some(
        (r) =>
          r.value.includes("PARTITIONED_CHROME_PLAINTEXT_NEVER_SELECTED") ||
          Buffer.from(r.encrypted_value).equals(sentinelCiphertext),
      ),
      false,
    );

    const target = recordingSession();
    const fullResult = await importChromeBrowserData({
      source: "chromium",
      profilePath: profileWithPartitionKey,
      platform: "darwin",
      logger,
      macChromeSafeStorageSecretReader: async () => CHROME_SECRET,
      localStorageImporter: async () => ({
        originsImported: 0,
        entriesImported: 0,
        originsSkipped: 0,
        originsFailed: 0,
      }),
      targetSession: target.session,
    });
    assert.equal(fullResult.success, true);
    assert.deepEqual(fullResult.cookies, {
      imported: 1,
      skipped: 2,
      failed: 0,
      partitionedSkipped: 2,
    });
    assert.deepEqual(
      target.cookies.map((cookie) => cookie.name),
      ["unpartitioned_auth"],
    );

    // When every encrypted row is partitioned, Safe Storage / Keychain is never touched.
    await mkdir(join(profilePartitionedOnly, "Network"), { recursive: true });
    const onlyPartDb = new DatabaseSync(join(profilePartitionedOnly, "Network", "Cookies"));
    onlyPartDb.exec(
      "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, value TEXT, encrypted_value BLOB, partition_key TEXT)",
    );
    onlyPartDb
      .prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(
        ".example.test",
        "only_chips",
        "/",
        expires,
        1,
        1,
        0,
        "",
        encryptChromeV10("partitioned-only", ".example.test"),
        "https://host.example.test",
      );
    onlyPartDb.close();

    let keychainReads = 0;
    const onlyPartResult = await importChromeCookies({
      profilePath: profilePartitionedOnly,
      platform: "darwin",
      logger,
      macChromeSafeStorageSecretReader: async () => {
        keychainReads += 1;
        return CHROME_SECRET;
      },
      targetSession: recordingSession().session,
    });
    assert.equal(keychainReads, 0, "partitioned rows are skipped before Keychain decryption");
    assert.equal(onlyPartResult.partitionedSkipped, 1);
    assert.deepEqual(onlyPartResult.stats, { imported: 0, skipped: 1, failed: 0 });

    // Legacy Chromium schema with top_frame_site_key only.
    await mkdir(join(profileLegacyTopFrame, "Network"), { recursive: true });
    const legacyDb = new DatabaseSync(join(profileLegacyTopFrame, "Network", "Cookies"));
    legacyDb.exec(
      "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, value TEXT, encrypted_value BLOB, top_frame_site_key TEXT)",
    );
    legacyDb
      .prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)")
      .run(".example.test", "legacy_part", "/", 0n, 0, 0, 1, "v", Buffer.alloc(0), "https://frame.test");
    legacyDb.close();

    const legacyResult = await importChromeCookies({
      profilePath: profileLegacyTopFrame,
      platform: "darwin",
      logger,
      targetSession: recordingSession().session,
    });
    assert.equal(legacyResult.partitionedSkipped, 1);

    // Migrated Chromium database containing BOTH partition_key and top_frame_site_key columns.
    await mkdir(join(profileMigratedBothColumns, "Network"), { recursive: true });
    const migratedDb = new DatabaseSync(join(profileMigratedBothColumns, "Network", "Cookies"));
    migratedDb.exec(
      "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, value TEXT, encrypted_value BLOB, top_frame_site_key TEXT, partition_key TEXT)",
    );
    const insertMigrated = migratedDb.prepare(
      "INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)",
    );
    // Unpartitioned in both columns -> imported.
    insertMigrated.run(".example.test", "both_empty_ok", "/", expires, 1, 0, 1, "ok", Buffer.alloc(0), "", "");
    // Non-empty partition_key, empty top_frame_site_key -> skipped as partitioned.
    insertMigrated.run(
      ".example.test",
      "pk_set",
      "/",
      expires,
      1,
      0,
      0,
      "skip-pk",
      Buffer.alloc(0),
      "",
      "https://pk.example.test",
    );
    // Empty string partition_key, non-empty top_frame_site_key -> COALESCE must still detect top_frame_site_key!
    insertMigrated.run(
      ".example.test",
      "tfsk_set_with_empty_pk",
      "/",
      expires,
      1,
      0,
      0,
      "skip-tfsk-empty",
      Buffer.alloc(0),
      "https://legacy-top-frame.example.test",
      "",
    );
    // NULL partition_key, non-empty top_frame_site_key -> skipped as partitioned.
    insertMigrated.run(
      ".example.test",
      "tfsk_set_with_null_pk",
      "/",
      expires,
      1,
      0,
      0,
      "skip-tfsk-null",
      Buffer.alloc(0),
      "https://null-pk-top-frame.example.test",
      null,
    );
    migratedDb.close();

    const migratedTarget = recordingSession();
    const migratedResult = await importChromeCookies({
      profilePath: profileMigratedBothColumns,
      platform: "darwin",
      logger,
      targetSession: migratedTarget.session,
    });
    assert.equal(migratedResult.rowCount, 4);
    assert.equal(migratedResult.partitionedSkipped, 3);
    assert.deepEqual(migratedResult.stats, { imported: 1, skipped: 3, failed: 0 });
    assert.deepEqual(
      migratedTarget.cookies.map((c) => c.name),
      ["both_empty_ok"],
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("OpenPrivacyAndSecuritySettings IPC contract validates panes at runtime and Main rejects unknown panes", async () => {
  // Compile-time check that PlatformChannelMap accepts undefined | PrivacySettingsPane.
  const validRequests: Array<
    PlatformChannelMap[typeof PlatformChannels.OpenPrivacyAndSecuritySettings]["request"]
  > = [undefined, "filesAndFolders", "fullDiskAccess"];
  const typedSample: OpenPrivacyAndSecuritySettingsRequest = validRequests[2];
  assert.equal(typedSample, "fullDiskAccess");

  assert.equal(openPrivacyAndSecuritySettingsRequestSchema.safeParse(undefined).success, true);
  assert.equal(
    openPrivacyAndSecuritySettingsRequestSchema.safeParse("filesAndFolders").success,
    true,
  );
  assert.equal(
    openPrivacyAndSecuritySettingsRequestSchema.safeParse("fullDiskAccess").success,
    true,
  );
  assert.equal(openPrivacyAndSecuritySettingsRequestSchema.safeParse("camera").success, false);
  assert.equal(openPrivacyAndSecuritySettingsRequestSchema.safeParse(null).success, false);
  assert.equal(
    openPrivacyAndSecuritySettingsRequestSchema.safeParse({ pane: "fullDiskAccess" }).success,
    false,
  );

  assert.equal(resolveMacPrivacySettingsUrl(undefined), MACOS_PRIVACY_FILES_AND_FOLDERS_URL);
  assert.equal(
    resolveMacPrivacySettingsUrl("filesAndFolders"),
    MACOS_PRIVACY_FILES_AND_FOLDERS_URL,
  );
  assert.equal(resolveMacPrivacySettingsUrl("fullDiskAccess"), MACOS_PRIVACY_FULL_DISK_ACCESS_URL);
  assert.equal(resolveMacPrivacySettingsUrl("unknownPane"), null);

  const openedUrls: string[] = [];
  assert.equal(
    await handleOpenPrivacyAndSecuritySettings(undefined, {
      platform: "darwin",
      openExternal: async (url) => void openedUrls.push(url),
    }),
    true,
  );
  assert.equal(
    await handleOpenPrivacyAndSecuritySettings("fullDiskAccess", {
      platform: "darwin",
      openExternal: async (url) => void openedUrls.push(url),
    }),
    true,
  );
  assert.equal(
    await handleOpenPrivacyAndSecuritySettings("fullDiskAccess", {
      platform: "linux",
      openExternal: async (url) => void openedUrls.push(url),
    }),
    false,
  );
  assert.deepEqual(openedUrls, [
    MACOS_PRIVACY_FILES_AND_FOLDERS_URL,
    MACOS_PRIVACY_FULL_DISK_ACCESS_URL,
  ]);

  for (const invalidPayload of ["unknownPane", "", null, 42, { pane: "fullDiskAccess" }]) {
    await assert.rejects(
      () =>
        handleOpenPrivacyAndSecuritySettings(invalidPayload, {
          platform: "darwin",
          openExternal: async (url) => void openedUrls.push(url),
        }),
      /Invalid macOS Privacy & Security settings pane/u,
    );
    await assert.rejects(
      () =>
        handleOpenPrivacyAndSecuritySettings(invalidPayload, {
          platform: "linux",
          openExternal: async (url) => void openedUrls.push(url),
        }),
      /Invalid macOS Privacy & Security settings pane/u,
    );
  }
  assert.equal(openedUrls.length, 2, "rejected unknown panes never invoke shell.openExternal");
});

test("macOS EPERM/EACCES classifies as browser_import_full_disk_access_required for Safari and Firefox", async () => {
  const safariDenied = await importSafariCookies({
    cookieFilePath:
      "/synthetic/Library/Containers/com.apple.Safari/Data/Library/Cookies/Cookies.binarycookies",
    platform: "darwin",
    logger,
    readFileBytes: async () => {
      const err = Object.assign(new Error("Operation not permitted"), { code: "EPERM" });
      throw err;
    },
    targetSession: recordingSession().session,
  });
  assert.equal(safariDenied.error, "browser_import_full_disk_access_required");

  const home = await mkdtemp(join(tmpdir(), "orvlet-ff-fda-"));
  try {
    const ffDir = join(
      home,
      "Library",
      "Application Support",
      "Firefox",
      "Profiles",
      "p1.default",
    );
    await mkdir(ffDir, { recursive: true });
    await writeFile(join(ffDir, "cookies.sqlite"), "");
    const firefoxDenied = await importFirefoxCookies({
      profilePath: ffDir,
      platform: "darwin",
      logger,
      databaseBackup: async () => {
        const err = Object.assign(new Error("Permission denied"), { code: "EACCES" });
        throw err;
      },
      targetSession: recordingSession().session,
    });
    assert.equal(firefoxDenied.error, "browser_import_full_disk_access_required");
  } finally {
    await rm(home, { recursive: true, force: true });
  }
});

test("unsupported platforms and administrator policy stop before touching disk or Keychain", async () => {
  let chromeDiscoveries = 0;
  let safariFileReads = 0;

  for (const source of ["chromium", "safari", "firefox"] as const) {
    const winResult = await importChromeBrowserData({
      source,
      platform: "win32",
      logger,
      chromeProfileDiscovery: async () => {
        chromeDiscoveries += 1;
        return { success: false, error: "chrome_profile_not_found" };
      },
      safariReadFileBytes: async () => {
        safariFileReads += 1;
        return new Uint8Array();
      },
      targetSession: recordingSession().session,
    });
    assert.equal(winResult.success, false);
    assert.equal(winResult.source, source);
    assert.equal(winResult.error, "browser_import_windows_unsupported");

    const policyBlocked = await importChromeBrowserData({
      source,
      platform: "darwin",
      logger,
      importAllowed: async () => false,
      chromeProfileDiscovery: async () => {
        chromeDiscoveries += 1;
        return { success: false, error: "chrome_profile_not_found" };
      },
      safariReadFileBytes: async () => {
        safariFileReads += 1;
        return new Uint8Array();
      },
      targetSession: recordingSession().session,
    });
    assert.equal(policyBlocked.success, false);
    assert.equal(policyBlocked.error, "chrome_import_blocked_by_administrator");
  }

  assert.equal(chromeDiscoveries, 0, "Windows/policy checks run before profile discovery");
  assert.equal(safariFileReads, 0, "Windows/policy checks run before reading Safari cookies");

  const safariOnLinux = await importChromeBrowserData({
    source: "safari",
    platform: "linux",
    logger,
    safariReadFileBytes: async () => {
      safariFileReads += 1;
      return new Uint8Array();
    },
    targetSession: recordingSession().session,
  });
  assert.equal(safariOnLinux.success, false);
  assert.equal(safariOnLinux.error, "safari_import_not_supported");
  assert.equal(safariFileReads, 0);
});
