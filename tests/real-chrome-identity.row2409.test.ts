// Row 2409: persistent "Your Chrome" identity and no saved-password access.
// Run with: pnpm exec tsx --test tests/real-chrome-identity.row2409.test.ts
import assert from "node:assert/strict";
import { mkdtemp, readdir, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  USER_CHROME_IDENTITY_FILE,
  ensureUserChromeIdentity,
} from "../packages/desktop/src/main/realChrome/userChromeIdentity.ts";
import {
  buildUserChromeLaunchArguments,
  launchUserChrome,
} from "../packages/desktop/src/main/realChrome/userChromeLauncher.ts";

const dir = "packages/desktop/src/main/realChrome";

test("identity is created once and reused across launches and sessions", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-ident-"));
  const profile = join(root, "chrome-for-orvlet");
  const spawnImpl = () => ({ unref() {}, once() {} });
  const discover = async () => "ws://127.0.0.1/devtools";
  try {
    const first = await launchUserChrome({
      executablePath: "chrome",
      profileDirectory: profile,
      port: 9300,
      spawnImpl,
      discover,
    });
    const second = await launchUserChrome({
      executablePath: "chrome",
      profileDirectory: profile,
      port: 9301,
      spawnImpl,
      discover,
    });
    assert.deepEqual(second, first);
    assert.equal((await ensureUserChromeIdentity(profile)).id, first.id);
    assert.match(first.fingerprint, /^[0-9a-f]{16}$/u);
    const files = await readdir(profile);
    assert.deepEqual(files, [USER_CHROME_IDENTITY_FILE]);
    // A different profile folder is a different browser.
    const other = await ensureUserChromeIdentity(join(root, "other"));
    assert.notEqual(other.id, first.id);
    assert.notEqual(other.fingerprint, first.fingerprint);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("corrupt identity file is replaced, not trusted", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-ident-"));
  try {
    const { writeFile } = await import("node:fs/promises");
    await writeFile(join(root, USER_CHROME_IDENTITY_FILE), "{nope");
    const identity = await ensureUserChromeIdentity(root);
    assert.ok(identity.id);
    assert.equal((await ensureUserChromeIdentity(root)).id, identity.id);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test("saved passwords are never read: no profile-data paths or password flags in realChrome", async () => {
  const forbidden = [
    /Login Data/iu,
    /Web Data/u,
    /Cookies["'`]/u,
    /password-store/iu,
    /use-mock-keychain/iu,
    /Network\.getAllCookies/u,
    /Storage\.getCookies/u,
    /PasswordManager/iu,
    /passwordsenabled/iu,
  ];
  for (const name of await readdir(dir)) {
    if (!name.endsWith(".ts")) continue;
    const text = await readFile(join(dir, name), "utf8");
    for (const pattern of forbidden) assert.doesNotMatch(text, pattern, `${name} matches ${pattern}`);
  }
  const args = buildUserChromeLaunchArguments(9222, "/p").join(" ");
  assert.doesNotMatch(args, /password|keychain|credential/iu);
});
