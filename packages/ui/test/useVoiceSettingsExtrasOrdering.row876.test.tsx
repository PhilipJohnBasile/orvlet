import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceInputDevicesResult, VoiceModeShortcutStatus } from "@orvlet/shared";
import { useVoiceSettingsExtras } from "../src/settings/useVoiceSettingsExtras.js";


function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (reason: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

async function mount(t: TestContext, initial: Partial<IPlatformService> | null) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.appendChild(container);
  const root = createRoot(container);
  let current!: ReturnType<typeof useVoiceSettingsExtras>;
  let mounted = true;
  let renders = 0;
  function Probe({ platform, refreshKey }: { platform: IPlatformService | null; refreshKey: unknown }) {
    current = useVoiceSettingsExtras(platform, refreshKey);
    renders++;
    return <><output>{current.recent.map((entry) => entry.text).join("|")}</output>
      <button onClick={current.clearRecent}>Clear history</button></>;
  }
  const render = async (platform: Partial<IPlatformService> | null, refreshKey: unknown = null) => {
    await act(async () => root.render(<Probe platform={platform as IPlatformService | null} refreshKey={refreshKey} />));
  };
  const unmount = async () => {
    if (mounted) { await act(async () => root.unmount()); mounted = false; }
    container.remove();
  };
  t.after(unmount);
  await render(initial);
  return {
    render, unmount, container,
    focus: () => act(async () => testDom.window.dispatchEvent(new testDom.window.Event("focus"))),
    clear: () => act(async () => container.querySelector<HTMLButtonElement>("button")!.click()),
    get current() { return current; },
    get renders() { return renders; },
  };
}

const oldDevice = { id: "old", name: "Disconnected microphone", isDefault: false };
const newDevice = { id: "new", name: "Connected microphone", isDefault: true };
const oldShortcut: VoiceModeShortcutStatus = { supported: true, enabled: true, shortcut: "old", registered: false, error: "in-use" };
const newShortcut: VoiceModeShortcutStatus = { supported: true, enabled: true, shortcut: "new", registered: true, error: null };

test("newer focus device result survives an older success or error reply", async (t) => {
  const olderResults: VoiceInputDevicesResult[] = [
    { ok: true, devices: [oldDevice] },
    { ok: false, message: "Old device error" },
  ];
  for (const olderResult of olderResults) {
    const older = deferred<VoiceInputDevicesResult>();
    let reads = 0, shortcutReads = 0;
    const f = await mount(t, {
      listVoiceInputDevices: () => ++reads === 1 ? older.promise : Promise.resolve({ ok: true, devices: [newDevice] }),
      getVoiceModeShortcutStatus: async () => { shortcutReads++; return newShortcut; },
    });
    await f.focus();
    assert.deepEqual(f.current.devices, [newDevice]);
    await act(async () => older.resolve(olderResult));
    assert.deepEqual(f.current.devices, [newDevice]);
    assert.equal(f.current.devicesMessage, null);
    assert.equal(shortcutReads, 1, "an obsolete refresh must not start its delayed shortcut read");
    await f.unmount();
  }
});

test("newer shortcut registration survives an out-of-order older shortcut reply", async (t) => {
  const older = deferred<VoiceModeShortcutStatus>();
  let reads = 0;
  const f = await mount(t, {
    getVoiceModeShortcutStatus: () => ++reads === 1 ? older.promise : Promise.resolve(newShortcut),
  });
  await f.focus();
  assert.deepEqual(f.current.voiceModeShortcut, newShortcut);
  await act(async () => older.resolve(oldShortcut));
  assert.deepEqual(f.current.voiceModeShortcut, newShortcut);
});

test("refreshKey retires pending device results even when the platform is unchanged", async (t) => {
  const older = deferred<VoiceInputDevicesResult>();
  let reads = 0, permissionRequests = 0, starts = 0;
  const platform: Partial<IPlatformService> = {
    listVoiceInputDevices: () => ++reads === 1 ? older.promise : Promise.resolve({ ok: true, devices: [newDevice] }),
    requestVoicePermission: async () => { permissionRequests++; throw new Error("Unexpected permission request"); },
    startVoiceDictation: async () => { starts++; throw new Error("Unexpected recording"); },
  };
  const f = await mount(t, platform);
  await f.render(platform, "preferences-refreshed");
  await act(async () => older.resolve({ ok: true, devices: [oldDevice] }));
  assert.deepEqual(f.current.devices, [newDevice]);
  assert.equal(permissionRequests, 0); assert.equal(starts, 0);
});

test("Clear leaves current device and shortcut results valid while retiring delayed history", async (t) => {
  const devices = deferred<VoiceInputDevicesResult>();
  let historyReads = 0, shortcutReads = 0;
  const f = await mount(t, {
    listVoiceInputDevices: () => devices.promise,
    getVoiceRecentDictations: async () => { historyReads++; return [{ id: "old", timestamp: 1, text: "Synthetic transcript" }]; },
    clearVoiceRecentDictations: async () => {},
    getVoiceModeShortcutStatus: async () => { shortcutReads++; return newShortcut; },
  });
  await f.clear();
  await act(async () => devices.resolve({ ok: true, devices: [newDevice] }));
  assert.deepEqual(f.current.devices, [newDevice]);
  assert.deepEqual(f.current.voiceModeShortcut, newShortcut);
  assert.deepEqual(f.current.recent, []);
  assert.equal(historyReads, 0); assert.equal(shortcutReads, 1);
});
