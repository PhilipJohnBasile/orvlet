// Row 2409: explicit per-site grants for the user's Chrome.
// Run with: pnpm exec tsx --test tests/user-chrome-site-grants.row2409.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  USER_CHROME_GRANTS_FILE,
  UserChromeSiteGrants,
  normalizeGrantOrigin,
} from "../packages/desktop/src/main/realChrome/userChromeSiteGrants.ts";

test("origins are exact and http(s) only", () => {
  assert.equal(normalizeGrantOrigin("https://Example.com/path?q=1"), "https://example.com");
  assert.equal(normalizeGrantOrigin("example.com"), "https://example.com");
  assert.equal(normalizeGrantOrigin("http://localhost:3000/x"), "http://localhost:3000");
  assert.equal(normalizeGrantOrigin("file:///etc/passwd"), null);
  assert.equal(normalizeGrantOrigin("javascript:alert(1)"), null);
  assert.equal(normalizeGrantOrigin("https://user:pw@example.com"), null);
});

test("nothing is granted by default; a grant covers only its origin and persists", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-grants-"));
  try {
    const grants = new UserChromeSiteGrants(dir);
    assert.equal(await grants.isGranted("https://example.com/"), false);
    assert.equal(await grants.isGranted("about:blank"), true);
    await grants.grant("https://example.com");
    assert.equal(await grants.isGranted("https://example.com/a/b"), true);
    assert.equal(await grants.isGranted("https://www.example.com/"), false);
    assert.equal(await grants.isGranted("https://example.com:8443/"), false);
    assert.equal(await grants.isGranted("http://example.com/"), false);
    const reopened = new UserChromeSiteGrants(dir);
    assert.deepEqual(await reopened.list(), ["https://example.com"]);
    await reopened.revoke("https://example.com/anything");
    assert.equal(await new UserChromeSiteGrants(dir).isGranted("https://example.com"), false);
    assert.equal(JSON.parse(await readFile(join(dir, USER_CHROME_GRANTS_FILE), "utf8")).origins.length, 0);
    await assert.rejects(() => grants.grant("ftp://example.com"));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("a corrupt grants file means no grants", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-grants-"));
  try {
    await writeFile(join(dir, USER_CHROME_GRANTS_FILE), "{nope");
    assert.deepEqual(await new UserChromeSiteGrants(dir).list(), []);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
