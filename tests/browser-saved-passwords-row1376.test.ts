// Run with: pnpm exec tsx --test tests/browser-saved-passwords-row1376.test.ts
// Row 1376: saved passwords for the credential fill (specs/browser-credential-fill-v153-row1376.md,
// "Saved passwords"): per-origin grants revalidated on every use, the synthetic test store, the
// packaged-build refusal of that store, and the Keychain helper's protocol (no Keychain access).
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import {
  BrowserPasswordGrants,
  createKeychainPasswordSource,
  createSavedPasswordFill,
  createTestPasswordSource,
  passwordTargetOf,
  resolveSavedPasswordSource,
} from "../packages/desktop/src/main/browserView/browserSavedPasswords.ts";

const ORIGIN = "https://127.0.0.1:8443";
const SECRET = "Synthetic-Saved-Pass-1376!";

async function scratch(t: TestContext): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-saved-passwords-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

async function harness(t: TestContext) {
  const dir = await scratch(t);
  const storePath = join(dir, "store.json");
  await writeFile(storePath, JSON.stringify({ [ORIGIN]: [{ account: "fixture-user", password: SECRET }] }));
  const grants = new BrowserPasswordGrants(join(dir, "grants.json"));
  const submitted: { windowId: number; requestId: string; value: string }[] = [];
  let origin: string | undefined = ORIGIN;
  const fill = createSavedPasswordFill({
    source: createTestPasswordSource(storePath),
    grants,
    pendingOrigin: (windowId, requestId) => (windowId === 1 && requestId === "req-1" ? origin : undefined),
    submit: async (windowId, payload) => {
      submitted.push({ windowId, ...payload });
      return { filled: true };
    },
  });
  return { dir, storePath, grants, fill, submitted, setOrigin: (next: string | undefined) => (origin = next) };
}

test("origins map to the exact Keychain server and port", () => {
  assert.deepEqual(passwordTargetOf("https://example.com"), { origin: "https://example.com", server: "example.com", port: 443 });
  assert.deepEqual(passwordTargetOf("https://127.0.0.1:8443"), { origin: ORIGIN, server: "127.0.0.1", port: 8443 });
  assert.equal(passwordTargetOf("http://example.com"), undefined);
  assert.equal(passwordTargetOf("https://example.com/login"), undefined, "an origin, not a URL");
});

test("without a grant the fill asks first; the explicit allow grants that exact origin and account", async (t) => {
  const { fill, grants, submitted } = await harness(t);
  const listed = await fill.accountsFor(1, "req-1");
  assert.deepEqual(listed, { available: true, source: listed.source, accounts: [{ account: "fixture-user", allowed: false }] });
  assert.equal(JSON.stringify(listed).includes(SECRET), false, "the renderer's list never carries a password");
  assert.deepEqual(await fill.fillFromSaved(1, { requestId: "req-1", account: "fixture-user", allowSite: false }), { filled: false, needsGrant: true });
  assert.equal(submitted.length, 0);
  assert.deepEqual(await fill.fillFromSaved(1, { requestId: "req-1", account: "fixture-user", allowSite: true }), { filled: true });
  assert.deepEqual(submitted, [{ windowId: 1, requestId: "req-1", value: SECRET }]);
  const saved = await grants.list();
  assert.equal(saved.length, 1);
  assert.equal(saved[0]!.origin, ORIGIN);
  assert.equal(saved[0]!.account, "fixture-user");
  assert.ok(saved[0]!.lastUsedAt, "the use is recorded");
  assert.equal((await fill.accountsFor(1, "req-1")).accounts[0]!.allowed, true);
});

test("the grant is revalidated on every use: revoke, removed item, changed page and other windows refuse", async (t) => {
  const { fill, grants, submitted, storePath, setOrigin, dir } = await harness(t);
  await grants.grant(ORIGIN, "fixture-user");
  assert.equal((await fill.fillFromSaved(1, { requestId: "req-1", account: "fixture-user", allowSite: false })).filled, true);
  // Revoked in Settings: the next use needs a new explicit allow.
  await grants.revoke(ORIGIN, "fixture-user");
  assert.deepEqual(await fill.fillFromSaved(1, { requestId: "req-1", account: "fixture-user", allowSite: false }), { filled: false, needsGrant: true });
  // Another window, another request or a page that moved get nothing.
  assert.deepEqual(await fill.fillFromSaved(2, { requestId: "req-1", account: "fixture-user", allowSite: true }), { filled: false, reason: "page_changed" });
  setOrigin(undefined);
  assert.deepEqual(await fill.fillFromSaved(1, { requestId: "req-1", account: "fixture-user", allowSite: true }), { filled: false, reason: "page_changed" });
  assert.deepEqual(await fill.accountsFor(1, "req-1"), { available: false, accounts: [] });
  setOrigin(ORIGIN);
  // The saved item disappeared: the grant is dropped and nothing is filled.
  await grants.grant(ORIGIN, "fixture-user");
  await writeFile(storePath, JSON.stringify({}));
  assert.deepEqual(await fill.fillFromSaved(1, { requestId: "req-1", account: "fixture-user", allowSite: false }), { filled: false, reason: "not_found" });
  assert.equal((await grants.list()).length, 0);
  assert.equal(submitted.length, 1, "only the first, granted use filled");
  // The grants file holds no secret.
  const file = await readFile(join(dir, "grants.json"), "utf8");
  assert.equal(file.includes(SECRET), false);
});

test("grants persist across restarts and Revoke all clears them", async (t) => {
  const dir = await scratch(t);
  const first = new BrowserPasswordGrants(join(dir, "grants.json"));
  await first.grant("https://a.example", "one");
  await first.grant("https://b.example", "two");
  const second = new BrowserPasswordGrants(join(dir, "grants.json"));
  assert.deepEqual((await second.list()).map((grant) => grant.origin), ["https://a.example", "https://b.example"]);
  assert.equal(await second.has("https://a.example", "two"), false, "a grant names one account");
  assert.deepEqual(await second.revoke(), []);
  assert.deepEqual(await new BrowserPasswordGrants(join(dir, "grants.json")).list(), []);
});

test("the test store is honored only by an unpackaged build", async (t) => {
  const dir = await scratch(t);
  const env = { ORVLET_BROWSER_PASSWORDS_TEST_STORE: join(dir, "store.json") };
  const unpackaged = await resolveSavedPasswordSource({ isPackaged: false, env, platform: "darwin", helperPath: join(dir, "missing") });
  assert.equal(unpackaged?.info.kind, "test-store");
  const packaged = await resolveSavedPasswordSource({ isPackaged: true, env, platform: "darwin", helperPath: join(dir, "missing") });
  assert.equal(packaged, null, "a packaged app ignores the test store and has no helper here");
  assert.equal(await resolveSavedPasswordSource({ isPackaged: false, env: { ORVLET_BROWSER_PASSWORDS_TEST_STORE: "relative.json" }, platform: "linux", helperPath: "x" }), null);
});

const helper = join(import.meta.dirname, "../packages/desktop/resources/browser-passwords/orvlet-browser-passwords");
test("the Keychain helper refuses malformed requests without touching the Keychain", { skip: !existsSync(helper) && "the helper is not built" }, async () => {
  const source = createKeychainPasswordSource({ executablePath: helper, timeoutMs: 10_000 });
  // An invalid server is refused before any Security.framework call.
  assert.deepEqual(await source.accounts({ origin: "https://x", server: "bad/host", port: 443 }), []);
  assert.deepEqual(await source.password({ origin: "https://x", server: "bad host", port: 443 }, "a"), { ok: false, reason: "unavailable" });
});
