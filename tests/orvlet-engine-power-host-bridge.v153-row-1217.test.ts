import assert from "node:assert/strict";
import test from "node:test";
import { hostIncomingMessageSchema } from "../packages/shared/src/validation.js";
import type { OrvletEnginePower } from "../packages/shared/src/orvlet-engine.js";
import { createOrvletEngineMainBridge } from "../packages/desktop/src/host/orvletEngineMainBridge.js";

const observed: OrvletEnginePower = {
  mode: "quiet",
  dutyCycle: 0.5,
  backgroundPaused: true,
  reasons: ["quiet"],
  conditions: { thermalState: 0, lowPowerMode: false, powerSource: "ac" },
};

test("the Main-to-Host power event accepts only a validated policy or explicit clear", () => {
  assert.equal(hostIncomingMessageSchema.safeParse({ type: "orvlet-engine-power-policy", policy: observed }).success, true);
  assert.equal(hostIncomingMessageSchema.safeParse({ type: "orvlet-engine-power-policy", policy: null }).success, true);
  assert.equal(hostIncomingMessageSchema.safeParse({ type: "orvlet-engine-power-policy", policy: { ...observed, backgroundPaused: "true" } }).success, false);
  assert.equal(hostIncomingMessageSchema.safeParse({ type: "orvlet-engine-power-policy", policy: null, token: "must-not-cross" }).success, false);
});

test("Host power subscribers receive the current snapshot and later clear events", () => {
  const bridge = createOrvletEngineMainBridge({ postToMain: () => {} });
  const received: Array<OrvletEnginePower | undefined> = [];
  const unsubscribe = bridge.onPower((policy) => received.push(policy));
  assert.deepEqual(received, [undefined]);

  bridge.handlePower(observed);
  assert.deepEqual(received, [undefined, observed]);
  const replay: Array<OrvletEnginePower | undefined> = [];
  const stopReplay = bridge.onPower((policy) => replay.push(policy));
  assert.deepEqual(replay, [observed]);

  bridge.handlePower(undefined);
  assert.deepEqual(received, [undefined, observed, undefined]);
  assert.deepEqual(replay, [observed, undefined]);
  unsubscribe();
  stopReplay();
  bridge.dispose();
});
