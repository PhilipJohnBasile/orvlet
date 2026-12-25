// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3453: persisted per-host SSH OSC 52 clipboard consent store and ITerminalService IPC methods.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createPersistedOsc52HostConsentStore } from "../src/terminal/osc52HostConsentPersistence.js";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

test("row 3453: persisted OSC 52 host consent store survives reload and enforces byte bounds", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-osc52-consent-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "terminal", "osc52-consent.json");

  const storeA = createPersistedOsc52HostConsentStore({ filePath });
  assert.equal(
    (await storeA.evaluate({ hostId: "local", isRemoteSsh: false, byteLength: 64 })).decision,
    "allow",
  );
  assert.equal(
    (await storeA.evaluate({ hostId: "Prod.Example.COM", isRemoteSsh: true, byteLength: 64 })).decision,
    "prompt",
  );
  assert.equal(
    (await storeA.evaluate({ hostId: "local", isRemoteSsh: false, byteLength: 300_000 })).decision,
    "deny",
  );

  await storeA.setHostDecision("Prod.Example.COM", "allow");
  await storeA.setHostDecision("untrusted.host", "deny");

  // Reload from disk in a fresh store instance (simulating Host restart).
  const storeB = createPersistedOsc52HostConsentStore({ filePath });
  assert.deepEqual(await storeB.list(), {
    "prod.example.com": "allow",
    "untrusted.host": "deny",
  });
  assert.equal(
    (await storeB.evaluate({ hostId: "prod.example.com", isRemoteSsh: true, byteLength: 128 })).decision,
    "allow",
  );
  assert.equal(
    (await storeB.evaluate({ hostId: "untrusted.host", isRemoteSsh: true, byteLength: 128 })).decision,
    "deny",
  );
  assert.equal(
    (await storeB.evaluate({ hostId: "prod.example.com", isRemoteSsh: true, byteLength: 300_000 })).decision,
    "deny",
  );

  await storeB.clearHostDecision("prod.example.com");
  const storeC = createPersistedOsc52HostConsentStore({ filePath });
  assert.equal(
    (await storeC.evaluate({ hostId: "prod.example.com", isRemoteSsh: true, byteLength: 64 })).decision,
    "prompt",
  );
});

test("row 3453: createTerminalService exposes OSC 52 per-host consent IPC methods backed by disk store", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-term-osc52-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const filePath = join(dir, "osc52-consent.json");
  const settingService = {
    get: async () => ({}),
    onChange: () => ({ dispose() {} }),
  } as unknown as ISettingService;

  const terminalService = createTerminalService({
    settingService,
    osc52Consent: { filePath },
  });
  t.after(() => terminalService.disposeAllAndWait());

  const initial = await terminalService.evaluateOsc52ClipboardConsent!({
    hostId: "build-box.internal",
    isRemoteSsh: true,
    byteLength: 512,
  });
  assert.equal(initial.decision, "prompt");

  const updated = await terminalService.setOsc52HostConsent!({
    hostId: "Build-Box.Internal",
    decision: "allow",
  });
  assert.deepEqual(updated, { "build-box.internal": "allow" });

  const afterAllow = await terminalService.evaluateOsc52ClipboardConsent!({
    hostId: "build-box.internal",
    isRemoteSsh: true,
    byteLength: 512,
  });
  assert.equal(afterAllow.decision, "allow");

  const listed = await terminalService.listOsc52HostConsents!();
  assert.deepEqual(listed, { "build-box.internal": "allow" });

  const cleared = await terminalService.clearOsc52HostConsent!({ hostId: "build-box.internal" });
  assert.deepEqual(cleared, {});
});
