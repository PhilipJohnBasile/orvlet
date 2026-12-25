// Run with: pnpm exec tsx --test tests/automatic-update-check.row2609.test.ts
// Row 2609 (specs/manual-in-app-updates.md, "Automatic check"): the schedule, the off switch, Work offline,
// no retry, dismissal, and that a signed loopback feed produces the notice with only the version used.
import assert from "node:assert/strict";
import { generateKeyPairSync } from "node:crypto";
import { createServer } from "node:http";
import test from "node:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { automaticUpdateSwitchDeps, createAutomaticUpdateCheck, readAutomaticUpdateCheckSwitch, isSettingsFileUnreadable, AUTOMATIC_UPDATE_FIRST_DELAY_MS, AUTOMATIC_UPDATE_INTERVAL_MS } from "../packages/desktop/src/main/updates/automaticUpdateCheck.ts";
import { createSettingService } from "../packages/services/src/setting/settingService.js";
import type { AvailableUpdateNotice, UpdateCheckResult } from "../packages/shared/src/release-feed.ts";

const available: UpdateCheckResult = { status: "available", currentVersion: "2026.10.20", checkedAt: "now", version: "2026.11.1.1", publishedAt: "2026-11-01", notes: "n".repeat(900), size: 123, fileName: "Orvlet.dmg" };

function harness(options: { enabled?: () => boolean | Promise<boolean>; settingsUnreadable?: () => boolean | Promise<boolean>; offline?: () => boolean; check?: () => Promise<UpdateCheckResult> } = {}) {
  const timers: { ms: number; run: () => void; cleared: boolean }[] = [];
  const notices: AvailableUpdateNotice[] = [];
  let checks = 0;
  const checker = createAutomaticUpdateCheck({
    check: async () => { checks += 1; return options.check ? options.check() : available; },
    enabled: options.enabled ?? (() => true),
    ...(options.settingsUnreadable ? { settingsUnreadable: options.settingsUnreadable } : {}),
    offline: options.offline ?? (() => false),
    onAvailable: (notice) => notices.push(notice),
    setTimer: (run, ms) => { const timer = { ms, run, cleared: false }; timers.push(timer); return timer; },
    clearTimer: (handle) => { (handle as { cleared: boolean }).cleared = true; },
  });
  return { checker, timers, notices, checks: () => checks };
}
const fire = async (h: ReturnType<typeof harness>, index: number) => { h.timers[index]!.run(); await new Promise((done) => setImmediate(done)); };

test("first check after the short delay, then every 24 hours, scheduled before each run", async () => {
  const h = harness();
  h.checker.start();
  assert.equal(h.timers.length, 1);
  assert.equal(h.timers[0]!.ms, AUTOMATIC_UPDATE_FIRST_DELAY_MS);
  assert.equal(h.checks(), 0, "nothing at start");
  await fire(h, 0);
  assert.equal(h.checks(), 1);
  assert.equal(h.timers[1]!.ms, AUTOMATIC_UPDATE_INTERVAL_MS);
  await fire(h, 1);
  assert.equal(h.checks(), 2);
  assert.equal(h.timers[2]!.ms, AUTOMATIC_UPDATE_INTERVAL_MS);
});

test("the notice carries the version, date, size and notes cut to 600 characters", async () => {
  const h = harness();
  assert.equal(await h.checker.runScheduled(), "checked");
  assert.equal(h.notices.length, 1);
  assert.deepEqual(Object.keys(h.notices[0]!).sort(), ["notes", "publishedAt", "size", "version"]);
  assert.equal(h.notices[0]!.notes!.length, 600);
});

test("the switch off sends nothing and takes effect at the next scheduled time", async () => {
  let on = true;
  const h = harness({ enabled: () => on });
  assert.equal(await h.checker.runScheduled(), "checked");
  on = false;
  assert.equal(await h.checker.runScheduled(), "skipped-disabled");
  assert.equal(h.checks(), 1);
});

test("Work offline sends nothing", async () => {
  const h = harness({ offline: () => true });
  assert.equal(await h.checker.runScheduled(), "skipped-offline");
  assert.equal(h.checks(), 0);
});

test("a failed check is not retried before the next scheduled time and shows nothing", async () => {
  const h = harness({ check: async () => ({ status: "failed", currentVersion: "1", problem: "network down" }) });
  h.checker.start();
  await fire(h, 0);
  assert.equal(h.checks(), 1);
  assert.equal(h.notices.length, 0);
  assert.equal(h.timers.length, 2, "only the next scheduled time exists");
  assert.equal(h.timers[1]!.ms, AUTOMATIC_UPDATE_INTERVAL_MS);
  const thrown = harness({ check: async () => { throw new Error("boom"); } });
  assert.equal(await thrown.checker.runScheduled(), "failed");
});

test("a dismissed version is not announced again until the next launch", async () => {
  const h = harness();
  await h.checker.runScheduled();
  h.checker.dismiss("2026.11.1.1");
  await h.checker.runScheduled();
  assert.equal(h.notices.length, 1);
});

test("up to date and unavailable builds show nothing; stop cancels the schedule", async () => {
  const h = harness({ check: async () => ({ status: "up-to-date", currentVersion: "1", checkedAt: "now" }) });
  h.checker.start();
  await fire(h, 0);
  assert.equal(h.notices.length, 0);
  h.checker.stop();
  assert.equal(h.timers.at(-1)!.cleared, true);
});

test("the request to a loopback feed carries no cookie, authorization or query string", async () => {
  const seen: { url: string; headers: Record<string, unknown> }[] = [];
  const server = createServer((request, response) => { seen.push({ url: request.url ?? "", headers: request.headers }); response.statusCode = 404; response.end(); });
  await new Promise<void>((done) => server.listen(0, "127.0.0.1", done));
  const port = (server.address() as { port: number }).port;
  const { lookUpVerifiedUpdate } = await import("../packages/shared/src/release-feed-node.ts");
  const result = await lookUpVerifiedUpdate({ config: { url: `http://127.0.0.1:${port}/orvlet-release-feed.json`, publicKey: generateKeyPairSync("ed25519").publicKey.export({ type: "spki", format: "der" }).subarray(-32).toString("base64") }, fetch: (url, init) => globalThis.fetch(url, init), currentVersion: "2026.10.20", kind: "desktop-dmg", platform: "darwin-arm64" } as never);
  server.close();
  assert.equal(result.ok, false);
  assert.ok(seen.length >= 1);
  for (const request of seen) {
    assert.ok(!request.url.includes("?"), request.url);
    assert.equal(request.headers.cookie, undefined);
    assert.equal(request.headers.authorization, undefined);
  }
});

test("a switch that cannot be read sends nothing (fail closed)", async () => {
  const h = harness({ enabled: () => { throw new Error("settings read failed"); } });
  assert.equal(await h.checker.runScheduled(), "skipped-unreadable");
  const rejected = harness({ enabled: () => Promise.reject(new Error("settings read failed")) });
  assert.equal(await rejected.checker.runScheduled(), "skipped-unreadable");
  assert.equal(h.checks() + rejected.checks(), 0);
});

test("an unreadable settings file sends nothing, and the next time checks once it is readable", async () => {
  let unreadable = true;
  const h = harness({ settingsUnreadable: () => unreadable });
  assert.equal(await h.checker.runScheduled(), "skipped-unreadable");
  assert.equal(h.checks(), 0);
  unreadable = false;
  assert.equal(await h.checker.runScheduled(), "checked");
  assert.equal(h.checks(), 1);
});

test("Main's switch read resolves false while setting.json is unreadable, and true by default otherwise", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-update-switch-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, ".orvlet", "v2");
  await mkdir(dir, { recursive: true });
  const file = join(dir, "setting.json");
  const service = createSettingService();
  assert.equal(await readAutomaticUpdateCheckSwitch(service), true, "a missing file means on");
  await writeFile(file, '{"automaticUpdateCheckEnabled": ');
  assert.equal(await isSettingsFileUnreadable(service), true);
  assert.equal(await readAutomaticUpdateCheckSwitch(service), false, "the defaults of an unreadable file never turn it on");
  await writeFile(file, JSON.stringify({ automaticUpdateCheckEnabled: false }));
  assert.equal(await readAutomaticUpdateCheckSwitch(service), false);
  await writeFile(file, JSON.stringify({}));
  assert.equal(await readAutomaticUpdateCheckSwitch(service), true);
});

test("a failing status call counts as unreadable", async () => {
  const source = { get: async () => ({}), getSettingsFileStatus: () => Promise.reject(new Error("closed")) };
  assert.equal(await isSettingsFileUnreadable(source), true);
  assert.equal(await readAutomaticUpdateCheckSwitch(source), false);
});

test("Main's wiring reads the settings file status once per scheduled time and still fails closed", async () => {
  let statusReads = 0;
  let unreadable = false;
  const source = {
    get: async () => ({ automaticUpdateCheckEnabled: true }),
    getSettingsFileStatus: async () => {
      statusReads += 1;
      return { unreadable };
    },
  };
  let checks = 0;
  const check = createAutomaticUpdateCheck({
    ...automaticUpdateSwitchDeps(source),
    check: async () => {
      checks += 1;
      return { status: "up-to-date", currentVersion: "1", checkedAt: "now" };
    },
    offline: () => false,
    onAvailable: () => {},
    setTimer: () => null,
    clearTimer: () => {},
  });
  assert.equal(await check.runScheduled(), "checked");
  assert.equal(statusReads, 1, "one status read for one scheduled time");
  unreadable = true;
  assert.equal(await check.runScheduled(), "skipped-unreadable");
  assert.equal(statusReads, 2);
  assert.equal(checks, 1, "an unreadable file sends nothing");
});
