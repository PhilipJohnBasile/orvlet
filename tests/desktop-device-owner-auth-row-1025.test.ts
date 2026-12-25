// Main's client for the app-lock LocalAuthentication helper (specs/desktop-app-lock-v153-row-1025.md):
// status parsing, exit-code categories, a missing helper, one prompt at a time and cancellation.
import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { ChildProcess } from "node:child_process";
import test from "node:test";
import {
  createDeviceOwnerAuth,
  DeviceOwnerAuthError,
  type DeviceOwnerAuthDependencies,
} from "../packages/desktop/src/main/desktopDeviceOwnerAuth.ts";

class FakeChild extends EventEmitter {
  readonly stdout = new EventEmitter();
  readonly signals: string[] = [];
  kill(signal: string) {
    this.signals.push(signal);
    return true;
  }
  finish(code: number | null, output = "") {
    if (output) this.stdout.emit("data", Buffer.from(output));
    this.emit("close", code);
  }
}

function harness(options: { helper?: string | null; exists?: boolean } = {}) {
  const spawned: { args: readonly string[]; child: FakeChild }[] = [];
  const timers: (() => void)[] = [];
  const dependencies: DeviceOwnerAuthDependencies = {
    helperPath: () => (options.helper === undefined ? "/app/orvlet-device-owner-auth" : options.helper),
    pathExists: async () => options.exists ?? true,
    spawn: (_command, args) => {
      const child = new FakeChild();
      spawned.push({ args, child });
      return child as unknown as ChildProcess;
    },
    setTimeout: (handler) => {
      timers.push(handler);
      return handler;
    },
    clearTimeout: (timer) => {
      const index = timers.indexOf(timer as () => void);
      if (index >= 0) timers.splice(index, 1);
    },
  };
  return { auth: createDeviceOwnerAuth(dependencies), spawned, timers };
}

const tick = () => new Promise((resolve) => setImmediate(resolve));

test("status parses the helper's answer and treats a missing or silent helper as unknown", async () => {
  const h = harness();
  const status = h.auth.status();
  await tick();
  assert.deepEqual(h.spawned[0].args, ["status"]);
  h.spawned[0].child.finish(0, '{"available":true,"biometry":"touchID"}\n');
  assert.deepEqual(await status, { available: true, biometry: "touchID" });

  const noPassword = harness();
  const unavailable = noPassword.auth.status();
  await tick();
  noPassword.spawned[0].child.finish(0, '{"available":false,"biometry":"none"}\n');
  assert.deepEqual(await unavailable, { available: false, biometry: "none" });

  assert.equal(await harness({ helper: null }).auth.status(), null, "no helper on this platform");
  assert.equal(await harness({ exists: false }).auth.status(), null, "helper not built");

  const garbled = harness();
  const garbledStatus = garbled.auth.status();
  await tick();
  garbled.spawned[0].child.finish(0, "not json");
  assert.equal(await garbledStatus, null);

  const hung = harness();
  const hungStatus = hung.auth.status();
  await tick();
  assert.equal(hung.timers.length, 1, "status is bounded by a timer");
  hung.timers[0]();
  assert.deepEqual(hung.spawned[0].child.signals, ["SIGKILL"]);
  hung.spawned[0].child.finish(null);
  assert.equal(await hungStatus, null);
});

test("authenticate resolves only on success and maps every other exit to a safe category", async () => {
  for (const [code, result] of [[1, "cancelled"], [2, "failed"], [3, "unavailable"], [64, "failed"], [null, "failed"]] as const) {
    const h = harness();
    const attempt = h.auth.authenticate("unlock Orvlet");
    await tick();
    assert.deepEqual(h.spawned[0].args, ["authenticate", "unlock Orvlet"]);
    assert.equal(h.timers.length, 0, "the owner may take as long as needed; no timer kills the prompt");
    h.spawned[0].child.finish(code);
    await assert.rejects(attempt, (error) => error instanceof DeviceOwnerAuthError && error.result === result);
  }
  const ok = harness();
  const success = ok.auth.authenticate("unlock Orvlet");
  await tick();
  ok.spawned[0].child.finish(0, '{"biometry":"touchID","result":"success"}\n');
  await success;

  await assert.rejects(harness({ exists: false }).auth.authenticate("unlock Orvlet"),
    (error) => error instanceof DeviceOwnerAuthError && error.result === "unavailable");
});

test("one prompt at a time; cancel stops the prompt in flight, which then reports cancelled", async () => {
  const h = harness();
  const first = h.auth.authenticate("unlock Orvlet");
  await tick();
  await assert.rejects(h.auth.authenticate("unlock Orvlet"), DeviceOwnerAuthError);
  assert.equal(h.spawned.length, 1, "no second helper while one prompt is open");
  h.auth.cancel();
  assert.deepEqual(h.spawned[0].child.signals, ["SIGTERM"]);
  h.spawned[0].child.finish(1);
  await assert.rejects(first, (error) => error instanceof DeviceOwnerAuthError && error.result === "cancelled");
  h.auth.cancel(); // nothing in flight: no effect
  assert.deepEqual(h.spawned[0].child.signals, ["SIGTERM"]);
});

test("screen lock wins over a helper success arriving after cancellation", async () => {
  const h = harness();
  const attempt = h.auth.authenticate("approve a pairing");
  await tick();
  h.auth.cancel();
  h.spawned[0].child.finish(0, '{"result":"success","method":"biometrics-or-companion"}');
  await assert.rejects(attempt, (error) => error instanceof DeviceOwnerAuthError && error.result === "cancelled");
});
