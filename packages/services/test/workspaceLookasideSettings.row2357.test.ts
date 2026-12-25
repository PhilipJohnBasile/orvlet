// Run through lane.sh build: pnpm exec tsx --test packages/services/test/workspaceLookasideSettings.row2357.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";
import { workspaceLookasideGrantSchema } from "@orvlet/shared/workspace-lookaside-settings";

test("private settings own opt-in/revoke epochs, reject stale and remote writes, retain other data", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-lookaside-setting-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  const dir = join(home, ".orvlet", "v2"); await mkdir(dir, { recursive: true });
  const file = join(dir, "setting.json");
  await writeFile(file, JSON.stringify({ futureSetting: { retained: true }, recentProjects: ["/keep"] }));
  const service = createSettingService();
  assert.deepEqual((await service.get()).workspaceLookaside, {});
  const grant = { workspacePath: "/project", consentEpoch: "", enabled: true, approvedText: ["Approved reusable local fixture."] };
  await service.update({ workspaceLookaside: { "/project": grant } });
  const first = (await service.get()).workspaceLookaside!["/project"]!;
  assert.ok(first.consentEpoch);
  await assert.rejects(service.update({ workspaceLookaside: { "/project": grant } }), /approval changed/u);
  await service.update({ workspaceLookaside: { "/project": { ...first, enabled: false, approvedText: [] } } });
  const revoked = (await service.get()).workspaceLookaside!["/project"]!;
  assert.notEqual(revoked.consentEpoch, first.consentEpoch);
  await service.update({ workspaceLookaside: { "/project": { ...revoked, enabled: true, approvedText: grant.approvedText } } });
  const regranted = (await service.get()).workspaceLookaside!["/project"]!;
  assert.notEqual(regranted.consentEpoch, revoked.consentEpoch);
  await service.update({ workspaceLookaside: { "/other": { ...grant, workspacePath: "/other" } } });
  assert.equal((await service.get()).workspaceLookaside!["/project"]!.consentEpoch, regranted.consentEpoch);
  await assert.rejects(service.update({ workspaceLookaside: { "remote:ssh:/project": grant } }), /local workspaces/u);
  const stored = JSON.parse(await readFile(file, "utf8"));
  assert.deepEqual(stored.futureSetting, { retained: true }); assert.deepEqual(stored.recentProjects, ["/keep"]);
});

test("approved corpus excludes known secrets/identifiers and respects wire bounds", () => {
  const grant = { workspacePath: "/project", consentEpoch: "epoch", enabled: true, approvedText: ["safe fixture"] };
  assert.equal(workspaceLookasideGrantSchema.safeParse(grant).success, true);
  for (const approvedText of [["sk-1234567890abcdefghijklmnop"], ["-----BEGIN PRIVATE KEY-----\nsecret\n-----END PRIVATE KEY-----"], Array(9).fill("safe"), ["x".repeat(65_537)]]) {
    assert.equal(workspaceLookasideGrantSchema.safeParse({ ...grant, approvedText }).success, false);
  }
});
