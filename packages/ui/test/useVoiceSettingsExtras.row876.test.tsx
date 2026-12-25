import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService, VoiceInputDevicesResult, VoiceRecentDictation } from "@orvlet/shared";
import { useVoiceSettingsExtras } from "../src/settings/useVoiceSettingsExtras.js";

const oldEntry: VoiceRecentDictation = { id: "old", timestamp: 1, text: "Synthetic old dictation." };
const newEntry: VoiceRecentDictation = { id: "new", timestamp: 2, text: "Synthetic new dictation." };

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

test("successful Clear retires the older focus read while a later legitimate read is accepted", async (t) => {
  const older = deferred<VoiceRecentDictation[]>();
  let reads = 0, clears = 0;
  const platform: Partial<IPlatformService> = {
    getVoiceRecentDictations: () => ++reads === 1 ? Promise.resolve([oldEntry])
      : reads === 2 ? older.promise : Promise.resolve([newEntry]),
    clearVoiceRecentDictations: async () => { clears++; },
  };
  const f = await mount(t, platform);
  assert.deepEqual(f.current.recent, [oldEntry]);
  await f.focus(); assert.equal(reads, 2);
  await f.clear(); assert.equal(clears, 1); assert.deepEqual(f.current.recent, []);
  await act(async () => older.resolve([oldEntry]));
  assert.deepEqual(f.current.recent, [], "older focus reply must not restore successfully cleared history");
  assert.equal(f.container.querySelector("output")!.textContent, "");
  await f.focus(); assert.deepEqual(f.current.recent, [newEntry]);
});

test("failed Clear preserves displayed history and does not retire a valid pending read", async (t) => {
  const older = deferred<VoiceRecentDictation[]>();
  let reads = 0;
  const f = await mount(t, {
    getVoiceRecentDictations: () => ++reads === 1 ? Promise.resolve([oldEntry]) : older.promise,
    clearVoiceRecentDictations: async () => { throw new Error("Synthetic clear failure"); },
  });
  await f.focus(); await f.clear();
  assert.deepEqual(f.current.recent, [oldEntry]);
  await act(async () => older.resolve([newEntry]));
  assert.deepEqual(f.current.recent, [newEntry]);
});

test("newer focus refresh retains authority when two history reads complete out of order", async (t) => {
  const older = deferred<VoiceRecentDictation[]>(), newer = deferred<VoiceRecentDictation[]>();
  let reads = 0;
  const f = await mount(t, {
    getVoiceRecentDictations: () => ++reads === 1 ? Promise.resolve([oldEntry])
      : reads === 2 ? older.promise : newer.promise,
  });
  await f.focus(); await f.focus();
  await act(async () => newer.resolve([newEntry]));
  await act(async () => older.resolve([oldEntry]));
  assert.deepEqual(f.current.recent, [newEntry]);
});

test("late history read from a replaced platform cannot overwrite its successor", async (t) => {
  const older = deferred<VoiceRecentDictation[]>();
  const f = await mount(t, { getVoiceRecentDictations: () => older.promise });
  await f.render({ getVoiceRecentDictations: async () => [newEntry] });
  assert.deepEqual(f.current.recent, [newEntry]);
  await act(async () => older.resolve([oldEntry]));
  assert.deepEqual(f.current.recent, [newEntry]);
});

test("late Clear acknowledgement from a replaced platform cannot clear successor history", async (t) => {
  const older = deferred<void>();
  const f = await mount(t, {
    getVoiceRecentDictations: async () => [oldEntry],
    clearVoiceRecentDictations: () => older.promise,
  });
  await f.clear();
  await f.render({ getVoiceRecentDictations: async () => [newEntry] });
  await act(async () => older.resolve());
  assert.deepEqual(f.current.recent, [newEntry]);
});

test("unmount retires pending history and Clear completions and removes the focus subscription", async (t) => {
  const older = deferred<VoiceRecentDictation[]>(), clear = deferred<void>();
  let reads = 0;
  const f = await mount(t, {
    getVoiceRecentDictations: () => { reads++; return older.promise; },
    clearVoiceRecentDictations: () => clear.promise,
  });
  await f.clear(); await f.unmount();
  const renders = f.renders;
  await act(async () => { older.resolve([oldEntry]); clear.resolve(); });
  await f.focus(); assert.equal(reads, 1); assert.equal(f.renders, renders);
  assert.deepEqual(f.current.recent, [], "a disposed hook must not accept its old history reply");
});

test("Clear also retires a refresh waiting for devices without invalidating device or shortcut results", async (t) => {
  const devices = deferred<VoiceInputDevicesResult>();
  let deviceReads = 0, historyReads = 0, shortcutReads = 0, permissionRequests = 0;
  const shortcut = { supported: true, enabled: false, shortcut: "CmdOrCtrl+Alt+;", registered: false, error: null } as const;
  const f = await mount(t, {
    listVoiceInputDevices: () => ++deviceReads === 1 ? Promise.resolve({ ok: true, devices: [] }) : devices.promise,
    getVoiceRecentDictations: async () => { historyReads++; return [oldEntry]; },
    clearVoiceRecentDictations: async () => {},
    getVoiceModeShortcutStatus: async () => { shortcutReads++; return shortcut; },
    requestVoicePermission: async () => { permissionRequests++; throw new Error("A settings refresh must not request permission"); },
  });
  await f.focus(); await f.clear();
  await act(async () => devices.resolve({ ok: true, devices: [{ id: "fixture-device", name: "Synthetic microphone", isDefault: false }] }));
  assert.deepEqual(f.current.recent, []);
  assert.equal(historyReads, 1, "retired refresh must not start its delayed history request");
  assert.deepEqual(f.current.devices, [{ id: "fixture-device", name: "Synthetic microphone", isDefault: false }]);
  assert.deepEqual(f.current.voiceModeShortcut, shortcut); assert.equal(shortcutReads, 2);
  assert.equal(permissionRequests, 0);
});

test("platform replacement discards pending device and shortcut results", async (t) => {
  const devices = deferred<VoiceInputDevicesResult>();
  const shortcut = deferred<{ supported: boolean; enabled: boolean; shortcut: string; registered: boolean; error: null }>();
  const f = await mount(t, {
    listVoiceInputDevices: () => devices.promise,
    getVoiceModeShortcutStatus: () => shortcut.promise,
  });
  const currentShortcut = { supported: true, enabled: false, shortcut: "new", registered: false, error: null } as const;
  await f.render({
    listVoiceInputDevices: async () => ({ ok: true, devices: [{ id: "new", name: "Current device", isDefault: false }] }),
    getVoiceModeShortcutStatus: async () => currentShortcut,
  });
  await act(async () => devices.resolve({ ok: true, devices: [{ id: "old", name: "Old device", isDefault: false }] }));
  await act(async () => shortcut.resolve({ ...currentShortcut, shortcut: "old" }));
  assert.deepEqual(f.current.devices, [{ id: "new", name: "Current device", isDefault: false }]);
  assert.deepEqual(f.current.voiceModeShortcut, currentShortcut);
});

test("refreshKey reads current history and missing optional platform operations remain harmless", async (t) => {
  let reads = 0;
  const platform = { getVoiceRecentDictations: async () => ++reads === 1 ? [oldEntry] : [newEntry] };
  const f = await mount(t, platform);
  await f.render(platform, "preferences-refreshed");
  assert.deepEqual(f.current.recent, [newEntry]); assert.equal(reads, 2);
  await f.render(null); await f.clear(); await f.focus();
  assert.deepEqual(f.current.recent, [newEntry], "absence of a Clear operation must not claim history was cleared");
});
