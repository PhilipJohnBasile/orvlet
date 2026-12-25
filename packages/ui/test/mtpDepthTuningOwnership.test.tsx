import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { AppSettings, IPlatformService } from "@orvlet/shared";
import type { OrvletEngineSupervisorState } from "@orvlet/shared/orvlet-engine";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { useMtpDepthTuning } from "../src/settings/local-models/useMtpDepthTuning.js";

function deferred<T>() {
  let resolve!: (value: T) => void, reject!: (error: unknown) => void;
  const promise = new Promise<T>((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}
const state = (loadedAt = 1) => ({ process: "running", generation: 7,
  status: { model: { id: "target", alias: "fast", format: "mlx", loadedAt, mtpDepth: 1 } },
}) as OrvletEngineSupervisorState;
const receipt = { version: "fixture", createdAt: "2026-10-04", model: "target", alias: "fast", loadedAt: 1,
  machine: { chip: "fixture", memoryBytes: 1024, osVersion: "fixture" },
  candidates: [{ depth: null, samples: [], medianGenerationTokensPerSecond: 1 },
    { depth: 1, samples: [], medianGenerationTokensPerSecond: 2 }], bestDepth: 1 };
function fixture() {
  let settings = { orvletEnginePresets: [{ model: "target", alias: "fast", temperature: 0.2 }] } as AppSettings;
  let heldRead: ReturnType<typeof deferred<AppSettings>> | undefined;
  let heldWrite: ReturnType<typeof deferred<{ outcome: "applied" }>> | undefined;
  let heldSweep: ReturnType<typeof deferred<{ state: OrvletEngineSupervisorState; receipt: typeof receipt }>> | undefined;
  let heldCancel: ReturnType<typeof deferred<boolean>> | undefined;
  const errors: string[] = [], states: OrvletEngineSupervisorState[] = [], synced: unknown[] = [];
  const writes: unknown[] = [], cancelled: string[] = [];
  const settingService = {
    get: () => heldRead?.promise ?? Promise.resolve(structuredClone(settings)),
    applyOrvletEngineMtpWinner: (request: { operationId: string; bestDepth: number | null }) => {
      writes.push(request);
      const commit = () => {
        if (cancelled.includes(request.operationId)) return { outcome: "cancelled" as const };
        settings = { ...settings, orvletEnginePresets: [{ ...settings.orvletEnginePresets![0]!, mtpDepth: request.bestDepth ?? undefined }] };
        return { outcome: "applied" as const };
      };
      return heldWrite ? heldWrite.promise.then(commit) : Promise.resolve(commit());
    },
    cancelOrvletEngineMtpWinner: (id: string) => { cancelled.push(id); return Promise.resolve(true); },
  };
  const providerSettingsService = {
    getOrvletEngineState: () => Promise.resolve(state()),
    tuneOrvletEngineMTPDepth: () => heldSweep?.promise ?? Promise.resolve({ state: state(), receipt }),
    cancelOrvletEngineMTPDepth: () => heldCancel?.promise ?? Promise.resolve(true),
  };
  return { errors, states, writes, cancelled, synced, settingService, providerSettingsService,
    persistedTarget: () => settings.orvletEnginePresets![0]!,
    services: { settingService, providerSettingsService } as unknown as IServiceAccessor,
    platform: { syncAppSettings: (patch: unknown) => synced.push(patch) } as unknown as IPlatformService,
    holdRead() { return heldRead = deferred<AppSettings>(); },
    holdWrite() { return heldWrite = deferred<{ outcome: "applied" }>(); },
    holdSweep() { return heldSweep = deferred<{ state: OrvletEngineSupervisorState; receipt: typeof receipt }>(); },
    holdCancel() { return heldCancel = deferred<boolean>(); },
    releaseRead(value: ReturnType<typeof deferred<AppSettings>>) { heldRead = undefined; value.resolve(structuredClone(settings)); },
  };
}
let control!: ReturnType<typeof useMtpDepthTuning>;
function Probe({ f, services = f.services, current = state() }:
  { f: ReturnType<typeof fixture>; services?: IServiceAccessor; current?: OrvletEngineSupervisorState }) {
  return <PlatformProvider platform={f.platform}><ServiceProvider services={services}>
    <Consumer f={f} current={current} />
  </ServiceProvider></PlatformProvider>;
}
function Consumer({ f, current }: { f: ReturnType<typeof fixture>; current: OrvletEngineSupervisorState }) {
  control = useMtpDepthTuning({ state: current, onState: (value) => f.states.push(value),
    onError: (value) => f.errors.push(value) });
  return <span>{control.open ? "open" : "closed"}</span>;
}
const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
const mount = () => createRoot(testDom.window.document.getElementById("root")!);

for (const replaced of ["provider", "settings"] as const) {
  test(`mounted Apply cannot save or publish through a replaced ${replaced} service`, async () => {
    const f = fixture(), next = fixture(), root = mount();
    try {
      await act(async () => root.render(<Probe f={f} />));
      await act(async () => control.tune());
      const held = f.holdRead();
      let pending!: Promise<void>;
      await act(async () => { pending = control.apply(); });
      const services = { ...f.services, ...(replaced === "provider"
        ? { providerSettingsService: next.providerSettingsService }
        : { settingService: next.settingService }) } as IServiceAccessor;
      await act(async () => root.render(<Probe f={f} services={services} />));
      await act(async () => { f.releaseRead(held); await pending; });
      assert.equal(f.writes.length, 0); assert.equal(next.writes.length, 0);
      assert.deepEqual(f.errors, []); assert.equal(f.states.length, 1);
      assert.deepEqual(f.synced, []); assert.equal(control.result, null);
    } finally { await act(async () => root.unmount()); }
  });
}
test("mounted duplicate Apply clicks before React commits admit one settings command", async () => {
  const f = fixture(), root = mount();
  try {
    await act(async () => root.render(<Probe f={f} />));
    await act(async () => control.tune());
    const held = f.holdWrite();
    let first!: Promise<void>, second!: Promise<void>;
    await act(async () => { first = control.apply(); second = control.apply(); });
    await flush();
    assert.equal(f.writes.length, 1);
    await act(async () => { held.resolve({ outcome: "applied" }); await Promise.all([first, second]); });
    assert.deepEqual(f.errors, []); assert.equal(control.open, false); assert.equal(f.synced.length, 1);
  } finally { await act(async () => root.unmount()); }
});
test("mounted model reload during the deferred settings read cannot persist an old winner", async () => {
  const f = fixture(), root = mount();
  try {
    await act(async () => root.render(<Probe f={f} />));
    await act(async () => control.tune());
    const held = f.holdRead(); let pending!: Promise<void>;
    await act(async () => { pending = control.apply(); });
    await act(async () => root.render(<Probe f={f} current={state(2)} />));
    await act(async () => { f.releaseRead(held); await pending; });
    assert.equal(f.writes.length, 0); assert.deepEqual(f.synced, []);
    assert.equal(control.canApply, false); assert.equal(f.states.length, 1);
  } finally { await act(async () => root.unmount()); }
});
test("mounted cancellation error from an obsolete sweep cannot publish into its replacement", async () => {
  const f = fixture(), next = fixture(), root = mount();
  try {
    await act(async () => root.render(<Probe f={f} />));
    const sweep = f.holdSweep(); let pending!: Promise<void>;
    await act(async () => { pending = control.tune(); });
    const cancelled = f.holdCancel(); let cancelling!: Promise<void>;
    await act(async () => { cancelling = control.cancel(); });
    await act(async () => root.render(<Probe f={f} services={next.services} />));
    await act(async () => { cancelled.reject(Error("old cancellation"));
      sweep.resolve({ state: state(), receipt }); await Promise.all([pending, cancelling]); });
    assert.deepEqual(f.errors, []); assert.deepEqual(f.states, []); assert.equal(control.result, null);
  } finally { await act(async () => root.unmount()); }
});

test("mounted Apply rechecks the actual Engine after a deferred settings read", async () => {
  const f = fixture(), root = mount();
  try {
    await act(async () => root.render(<Probe f={f} />));
    await act(async () => control.tune());
    const held = f.holdRead(); let pending!: Promise<void>;
    await act(async () => { pending = control.apply(); });
    f.providerSettingsService.getOrvletEngineState = () => Promise.resolve(state(2));
    await act(async () => { f.releaseRead(held); await pending; });
    assert.equal(f.writes.length, 0); assert.deepEqual(f.synced, []);
    assert.match(f.errors[0]!, /measured model is stale/u);
  } finally { await act(async () => root.unmount()); }
});
test("mounted service replacement cancels the admitted Apply UUID before its deferred commit", async () => {
  const f = fixture(), next = fixture(), root = mount();
  try {
    await act(async () => root.render(<Probe f={f} />));
    await act(async () => control.tune());
    const held = f.holdWrite(); let pending!: Promise<void>;
    await act(async () => { pending = control.apply(); });
    await flush(); assert.equal(f.writes.length, 1);
    await act(async () => root.render(<Probe f={f} services={next.services} />));
    await act(async () => { held.resolve({ outcome: "applied" }); await pending; });
    assert.equal(f.cancelled[0], (f.writes[0] as { operationId: string }).operationId);
    assert.equal(f.persistedTarget().mtpDepth, undefined);
    assert.deepEqual(f.errors, []); assert.deepEqual(f.synced, []); assert.equal(f.states.length, 1);
  } finally { await act(async () => root.unmount()); }
});
test("mounted Apply sends the measured receipt and reports a winner the settings owner withheld (row 1115)", async () => {
  const f = fixture(), root = mount();
  f.settingService.applyOrvletEngineMtpWinner = (request) => {
    f.writes.push(request);
    return Promise.resolve({ outcome: "withheld" as never });
  };
  try {
    await act(async () => root.render(<Probe f={f} />));
    await act(async () => control.tune());
    await act(async () => control.apply());
    assert.equal(f.writes.length, 1);
    assert.deepEqual((f.writes[0] as { receipt: unknown }).receipt, receipt,
      "the Engine's receipt reaches the settings owner without the UI's generation tag");
    assert.match(f.errors[0]!, /conditions that distort it/u);
    assert.deepEqual(f.synced, []); assert.equal(f.persistedTarget().mtpDepth, undefined);
  } finally { await act(async () => root.unmount()); }
});
