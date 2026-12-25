import assert from "node:assert/strict";
import test from "node:test";
import { RemoteControlController } from "@orvlet/services/remote-control/remoteControlController";
import { RemoteControlRelay } from "@orvlet/services/remote-control/remoteControlRelay";
import type { RemoteControlStore } from "@orvlet/services/remote-control/remoteControlStore";

test("headless header loading never briefly starts the previously saved LAN listener", async () => {
  let admissions = 0;
  const relay = new RemoteControlRelay({ now: Date.now, windowOrder: () => [], sendWindowState() {}, sendAction: () => false, sendStart: () => false, sentMessages: () => [] });
  const controller = new RemoteControlController({
    store: { loadHeader: async () => ({ kind: "loaded", data: { config: { enabled: true, address: "192.168.1.9", port: 4747 }, certificatePem: null, hasSealed: false } }) } as unknown as RemoteControlStore,
    relay, now: Date.now, hostInfo: () => ({ name: "fixture", version: "test" }),
    listInterfaces: () => [{ kind: "lan", address: "192.168.1.9", interfaceName: "fixture" }],
    encryptionAvailable: async () => { admissions++; return false; },
    onStateChanged() {}, logger: { info() {}, warn() {} },
  });
  const state = await controller.initialize({ start: false });
  assert.equal(state.running, false);
  assert.equal(admissions, 0, "no keychain or listener work before the startup address is applied");
  await controller.shutdown();
});
