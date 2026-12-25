// Run with: pnpm exec tsx --test tests/chrome-browser-data.test.ts
// Chrome cookie import and Clear browsing data for the built-in browser (Settings ▸ Browser):
// cookies are read from a fixture Chrome profile (a real SQLite "Cookies" database in a temporary
// folder, schema 24 with host digests, v10-encrypted and plain values), decrypted with the Safe Storage
// secret, mapped to Electron cookie details and written to the target session. The user's own
// Chrome profile and Keychain are never read: the Safe Storage secret comes from the test's reader and
// the Electron session is a recording stand-in (the external boundary).
import assert from "node:assert/strict";
import { createCipheriv, createHash, pbkdf2Sync } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { registerHooks } from "node:module";
import test from "node:test";

// These Main-process modules import Electron, which only exists inside the app. Under Node the
// `electron` import resolves to an empty module; every Electron object the code uses is passed in.
registerHooks({
  resolve(specifier, context, nextResolve) {
    if (specifier === "electron") {
      return {
        url: "data:text/javascript,export const BrowserWindow = class {}; export const session = {}; export const app = {}; export default {};",
        shortCircuit: true,
      };
    }
    return nextResolve(specifier, context);
  },
});
const { importChromeCookies } = await import("../packages/desktop/src/main/chromeCookieManager.ts");
const { ChromeCookieAccessDeniedError } = await import("../packages/desktop/src/main/chromeCredentialManager.ts");
const { clearEmbeddedBrowserData, importChromeBrowserData } = await import("../packages/desktop/src/main/browserDataManager.ts");

const SECRET = "fixture-safe-storage-secret";
const CHROME_EPOCH_OFFSET_MICROSECONDS = 11_644_473_600_000_000n;

function encrypt(value: string, hostKey: string, secret = SECRET, prefix = "v10", iterations = 1003): Buffer {
  const key = pbkdf2Sync(secret, "saltysalt", iterations, 16, "sha1");
  const cipher = createCipheriv("aes-128-cbc", key, Buffer.alloc(16, 0x20));
  const plain = Buffer.concat([createHash("sha256").update(hostKey).digest(), Buffer.from(value, "utf8")]);
  return Buffer.concat([Buffer.from(prefix), cipher.update(plain), cipher.final()]);
}

async function chromeProfile(
  rows: Array<[string, string, Buffer]> = [
    [".example.test", "session_id", encrypt("s3cr3t-session", ".example.test")],
    ["other.example.test", "unreadable", encrypt("nope", "other.example.test", "wrong-secret")],
  ],
): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "orvlet-chrome-profile-"));
  const profile = join(root, "Default");
  await mkdir(join(profile, "Network"), { recursive: true });
  const db = new DatabaseSync(join(profile, "Network", "Cookies"));
  db.exec("CREATE TABLE meta (key TEXT PRIMARY KEY, value TEXT)");
  db.exec("INSERT INTO meta VALUES ('version', '24')");
  db.exec(
    "CREATE TABLE cookies (host_key TEXT, name TEXT, path TEXT, expires_utc INTEGER, is_secure INTEGER, is_httponly INTEGER, samesite INTEGER, value TEXT, encrypted_value BLOB)",
  );
  const insert = db.prepare("INSERT INTO cookies VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)");
  const expires = (unixSeconds: number) => BigInt(unixSeconds) * 1_000_000n + CHROME_EPOCH_OFFSET_MICROSECONDS;
  insert.run(rows[0]![0], rows[0]![1], "/", expires(2_000_000_000), 1, 1, 1, "", rows[0]![2]);
  insert.run("app.example.test", "theme", "/settings", 0n, 0, 0, 2, "dark", Buffer.alloc(0));
  for (const [host, name, value] of rows.slice(1)) insert.run(host, name, "/", expires(2_000_000_000), 1, 0, 0, "", value);
  db.close();
  return profile;
}

function recordingSession() {
  const cookies: Electron.CookiesSetDetails[] = [];
  const calls: string[] = [];
  return {
    cookies,
    calls,
    session: {
      clearCache: async () => void calls.push("clearCache"),
      clearStorageData: async (options?: Electron.ClearStorageDataOptions) =>
        void calls.push(`clearStorageData:${options?.storages ? options.storages.join(",") : "all"}`),
      cookies: {
        set: async (details: Electron.CookiesSetDetails) => void cookies.push(details),
        flushStore: async () => void calls.push("flushStore"),
      },
    },
  };
}

const logger = { info: () => undefined, warn: () => undefined };

test("cookies from a Chrome profile are decrypted, mapped and written to the built-in browser", async () => {
  const profile = await chromeProfile();
  try {
    const target = recordingSession();
    let secretReads = 0;
    const result = await importChromeCookies({
      profilePath: profile,
      logger,
      platform: "darwin",
      macChromeSafeStorageSecretReader: async () => {
        secretReads += 1;
        return SECRET;
      },
      targetSession: target.session,
    });
    assert.equal(secretReads, 1, "the Safe Storage secret is read once");
    assert.equal(result.databaseFound, true);
    assert.equal(result.rowCount, 3);
    assert.deepEqual(result.stats, { imported: 2, skipped: 1, failed: 0 });
    assert.deepEqual(result.issues, ["chrome_cookie_protection_unsupported"], "a cookie that fails to decrypt is skipped and reported");
    const byName = new Map(target.cookies.map((cookie) => [cookie.name, cookie]));
    assert.deepEqual(byName.get("session_id"), {
      url: "https://example.test/",
      name: "session_id",
      value: "s3cr3t-session",
      domain: ".example.test",
      path: "/",
      secure: true,
      httpOnly: true,
      sameSite: "lax",
      expirationDate: 2_000_000_000,
    });
    const theme = byName.get("theme")!;
    assert.equal(theme.url, "http://app.example.test/settings");
    assert.equal(theme.value, "dark");
    assert.equal(theme.sameSite, "strict");
    assert.equal(theme.domain, undefined, "a host-only cookie stays host-only");
    assert.ok(theme.expirationDate! > Date.now() / 1000 + 300 * 24 * 3600, "a session cookie gets a long expiry");
    assert.ok(target.calls.includes("flushStore"));
  } finally {
    await rm(join(profile, ".."), { recursive: true, force: true });
  }
});

test("non-macOS desktop platforms refuse Chrome cookie import (Apple Silicon macOS desktop only)", async () => {
  const profile = await chromeProfile([
    [".example.test", "session_id", encrypt("s3cr3t-session", ".example.test", "peanuts", "v10", 1)],
  ]);
  try {
    const target = recordingSession();
    const result = await importChromeCookies({
      profilePath: profile,
      logger,
      platform: "linux",
      targetSession: target.session,
    });
    assert.equal(result.databaseFound, false);
    assert.equal(result.error, "chrome_import_not_supported");
    assert.deepEqual(target.cookies, []);
  } finally {
    await rm(join(profile, ".."), { recursive: true, force: true });
  }
});

test("a denied Keychain request stops the whole import; a missing profile is reported", async () => {
  const profile = await chromeProfile();
  try {
    const target = recordingSession();
    const denied = await importChromeBrowserData({
      profilePath: profile,
      logger,
      targetSession: target.session,
      platform: "darwin",
      macChromeSafeStorageSecretReader: async () => {
        throw new ChromeCookieAccessDeniedError();
      },
      localStorageImporter: async () => {
        throw new Error("LocalStorage must not be read after the user denied access");
      },
    });
    assert.equal(denied.success, false);
    assert.equal(denied.error, "chrome_cookie_access_denied");
    assert.deepEqual(target.cookies, []);

    const missing = await importChromeBrowserData({ profilePath: join(profile, "..", "Nope"), logger, targetSession: target.session });
    assert.equal(missing.error, "chrome_profile_not_found");
  } finally {
    await rm(join(profile, ".."), { recursive: true, force: true });
  }
});

test("Clear browsing data clears the cache only, or everything", async () => {
  const cacheOnly = recordingSession();
  assert.deepEqual(await clearEmbeddedBrowserData({ logger, mode: "cache", targetSession: cacheOnly.session }), { success: true });
  assert.deepEqual(cacheOnly.calls, ["clearCache", "clearStorageData:shadercache,serviceworkers,cachestorage"]);

  const everything = recordingSession();
  assert.deepEqual(await clearEmbeddedBrowserData({ logger, mode: "all", targetSession: everything.session }), { success: true });
  assert.deepEqual(everything.calls, ["clearCache", "clearStorageData:all"]);

  const failing = recordingSession();
  failing.session.clearCache = async () => {
    throw new Error("session destroyed");
  };
  assert.deepEqual(await clearEmbeddedBrowserData({ logger, mode: "all", targetSession: failing.session }), {
    success: false,
    error: "embedded_browser_clear_failed",
  });
});

// Row 3125 (specs/managed-policy.md, "Administrator switches"): allowCookieImport:false stops the
// import before Chrome's profile, Keychain or database is touched.
test("allowCookieImport:false blocks the import before anything of Chrome is read (control: allowed reads)", async () => {
  let discoveries = 0;
  const options = {
    logger: { info: () => {}, warn: () => {}, error: () => {} } as never,
    chromeExecutablePath: "/nonexistent/Chrome",
    chromeProfileDiscovery: async () => {
      discoveries += 1;
      return { success: false as const, error: "chrome_profile_not_found" as const };
    },
  };
  const control = await importChromeBrowserData({ ...options, importAllowed: async () => true });
  assert.equal(discoveries, 1, "control: allowed, so Chrome's profile is looked up");
  assert.equal(control.error, "chrome_profile_not_found");
  const blocked = await importChromeBrowserData({ ...options, importAllowed: async () => false });
  assert.equal(discoveries, 1, "blocked: nothing of Chrome is read");
  assert.equal(blocked.success, false);
  assert.equal(blocked.error, "chrome_import_blocked_by_administrator");
});
