// Run with: pnpm exec tsx --test tests/app-lock-totp.row3238.test.ts
// specs/app-lock-totp.md (row 3238): RFC 6238 vectors, enrollment, verification, replay, single-use backup
// codes, lockout, recovery and disable, with a sealed file on disposable temp state.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { base32Decode, hotp, matchTotpStep, totpCode, totpUri } from "../packages/shared/src/app-lock-totp.ts";
import { createAppLockTotp } from "../packages/desktop/src/main/desktopAppLockTotp.ts";

const RFC_SECRET = "GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ"; // ASCII "12345678901234567890"

test("RFC 6238 SHA-1 vectors (6 digits) and base32", () => {
  assert.equal(Buffer.from(base32Decode(RFC_SECRET)!).toString("ascii"), "12345678901234567890");
  assert.equal(totpCode(RFC_SECRET, 59_000), "287082");
  assert.equal(totpCode(RFC_SECRET, 1_111_111_109_000), "081804");
  assert.equal(totpCode(RFC_SECRET, 1_234_567_890_000), "005924");
  assert.equal(totpCode(RFC_SECRET, 2_000_000_000_000), "279037");
  assert.equal(hotp(RFC_SECRET, 0), "755224"); // RFC 4226 appendix D
  assert.equal(matchTotpStep(RFC_SECRET, "287082", 59_000 + 30_000), 1, "one step of drift is accepted");
  assert.equal(matchTotpStep(RFC_SECRET, "287082", 59_000 + 90_000), null, "older codes are refused");
  assert.match(totpUri(RFC_SECRET), /^otpauth:\/\/totp\/Orvlet%3AOrvlet%20app%20lock\?secret=GEZD/u);
});

async function harness() {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-totp-"));
  const clock = { now: 1_700_000_000_000 };
  const encryption = { encrypt: async (t: string) => `sealed:${Buffer.from(t).toString("base64")}`, decrypt: async (c: string) => Buffer.from(c.slice(7), "base64").toString() };
  const filePath = join(dir, "app-lock-totp.json");
  const make = () => createAppLockTotp({ filePath, encryption, now: () => clock.now });
  return { dir, clock, filePath, make, service: make(), cleanup: () => rm(dir, { recursive: true, force: true }) };
}

test("enroll, verify, replay, backup codes are single use, lockout, regenerate, disable", async () => {
  const h = await harness();
  try {
    assert.deepEqual(await h.service.status(), { enrolled: false, pending: false, backupCodesRemaining: 0, lockedUntil: 0 });
    assert.deepEqual(await h.service.verify("123456"), { ok: false, reason: "notEnrolled", message: "No second factor is set up." });
    const begin = await h.service.beginEnrollment();
    assert.equal((await h.service.status()).enrolled, false, "not enrolled until the first code is confirmed");
    assert.equal((await h.service.confirmEnrollment("000000")).ok, false);
    const confirmed = await h.service.confirmEnrollment(totpCode(begin.secret, h.clock.now));
    assert.ok(confirmed.ok);
    const backup = (confirmed as { backupCodes: string[] }).backupCodes;
    assert.equal(backup.length, 10);
    const sealed = await readFile(h.filePath, "utf8");
    assert.ok(!sealed.includes(begin.secret) && !backup.some((code) => sealed.includes(code.replace("-", ""))), "nothing readable on disk");
    assert.equal((await h.service.status()).backupCodesRemaining, 10);
    // The enrollment code is spent: replay refused; the next step's code works.
    assert.equal((await h.service.verify(totpCode(begin.secret, h.clock.now))).ok, false, "a code is never accepted twice");
    h.clock.now += 30_000;
    const good = await h.service.verify(totpCode(begin.secret, h.clock.now));
    assert.ok(good.ok && good.method === "totp");
    // Backup code: works once, a second use is refused.
    const first = await h.service.verify(backup[0]!);
    assert.ok(first.ok && first.method === "backup" && first.backupCodesRemaining === 9);
    assert.equal((await h.service.verify(backup[0]!)).ok, false, "single use");
    // Survives a restart (new service over the same file).
    const restarted = h.make();
    assert.equal((await restarted.status()).backupCodesRemaining, 9);
    // Lockout after five wrong codes, then it clears.
    for (let i = 0; i < 3; i += 1) assert.equal(((await restarted.verify("111111")) as { reason: string }).reason, "wrong");
    const locked = (await restarted.verify("111111")) as { reason: string; lockedUntil: number };
    assert.equal(locked.reason, "lockedOut");
    h.clock.now += 1000;
    const stillLocked = await restarted.verify(backup[1]!);
    assert.equal(stillLocked.ok, false, "even a right code waits out the lockout");
    h.clock.now += 31_000;
    assert.ok((await restarted.verify(backup[1]!)).ok);
    // Regenerate replaces every old code.
    const regenerated = await restarted.regenerateBackupCodes(backup[2]!);
    assert.ok(regenerated.ok);
    assert.equal((await restarted.verify(backup[3]!)).ok, false, "old backup codes stop working");
    // Disable needs a valid proof; a wrong one changes nothing.
    assert.equal((await restarted.disable("222222")).ok, false);
    assert.equal((await restarted.status()).enrolled, true);
    h.clock.now += 30_000;
    assert.ok((await restarted.disable((regenerated as { backupCodes: string[] }).backupCodes[0]!)).ok);
    assert.equal((await restarted.status()).enrolled, false);
    await assert.rejects(() => readFile(h.filePath), /ENOENT/u, "disable removes the secret");
  } finally {
    await h.cleanup();
  }
});

test("a file that cannot be opened fails closed and is never overwritten", async () => {
  const h = await harness();
  try {
    const begin = await h.service.beginEnrollment();
    await h.service.confirmEnrollment(totpCode(begin.secret, h.clock.now));
    const broken = createAppLockTotp({ filePath: h.filePath, encryption: { encrypt: async (t) => t, decrypt: async () => { throw new Error("keychain"); } }, now: () => h.clock.now });
    await assert.rejects(() => broken.status(), /could not be opened/u);
    await assert.rejects(() => broken.beginEnrollment(), /could not be opened/u);
    assert.ok((await readFile(h.filePath, "utf8")).includes("sealed:"), "original bytes kept");
  } finally {
    await h.cleanup();
  }
});
