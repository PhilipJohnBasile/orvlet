import "./domGlobals.js";
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import test from "node:test";
import type { BackgroundActivityRequest } from "@orvlet/shared/background-activity";
import { subscribeBackgroundActivityRequests } from "../src/store/backgroundActivityRequests.js";
import { BACKGROUND_ACTIVITY_STORAGE_KEY, useBackgroundActivityStore } from "../src/store/backgroundActivityStore.js";

test("a new preset is applied once, preserves custom settings and respects local edits during a read", async (t) => {
  const store = useBackgroundActivityStore;
  const state = store.getState;
  const original = state();
  t.after(() => {
    store.setState(original);
    window.localStorage.removeItem(BACKGROUND_ACTIVITY_STORAGE_KEY);
  });
  state().setCustom({ refreshSeconds: 120 });
  state().setProfile("custom");
  const before = state().custom;
  const battery = { id: randomUUID(), profile: "battery-saver" } as const;
  const fast = { id: randomUUID(), profile: "performance" } as const;
  const pending: Array<(request: BackgroundActivityRequest | null) => void> = [];
  let notify: (() => void) | undefined;
  const dispose = subscribeBackgroundActivityRequests({
    onBackgroundActivityRequestChanged: (listener) => {
      notify = listener;
      return () => { notify = undefined; };
    },
    getBackgroundActivityRequest: () => {
      assert.ok(notify);
      return new Promise((resolve) => pending.push(resolve));
    },
  });
  assert.ok(notify && dispose);
  assert.equal(pending.length, 1);
  notify();
  pending.pop()!(battery);
  await Promise.resolve();
  assert.equal(state().profile, "battery-saver");
  pending.shift()!(fast);
  await Promise.resolve();
  assert.equal(state().profile, "battery-saver");
  assert.deepEqual(state().custom, before);
  state().setProfile("custom");
  notify();
  pending.shift()!(battery);
  await Promise.resolve();
  assert.equal(state().profile, "custom");
  notify();
  state().setProfile("balanced");
  notify();
  pending.shift()!(fast);
  await Promise.resolve();
  assert.equal(state().profile, "balanced");
  pending.shift()!(fast);
  await Promise.resolve();
  assert.equal(state().profile, "balanced");
  assert.equal(state().appliedRequestId, fast.id);
  assert.equal(JSON.parse(window.localStorage.getItem(BACKGROUND_ACTIVITY_STORAGE_KEY)!).appliedRequestId, fast.id);
  const remoteCustom = { ...before, refreshSeconds: 300 };
  window.localStorage.setItem(BACKGROUND_ACTIVITY_STORAGE_KEY, JSON.stringify({
    profile: "custom", appliedRequestId: fast.id, custom: remoteCustom,
  }));
  notify();
  pending.shift()!({ ...fast, id: randomUUID() });
  await Promise.resolve();
  assert.equal(state().profile, "performance");
  assert.deepEqual(state().custom, remoteCustom);
  assert.deepEqual(JSON.parse(window.localStorage.getItem(BACKGROUND_ACTIVITY_STORAGE_KEY)!).custom, remoteCustom);
  const otherWindow = { id: randomUUID(), profile: "balanced" } as const;
  const newerCustom = { ...remoteCustom, refreshSeconds: 180 };
  window.localStorage.setItem(BACKGROUND_ACTIVITY_STORAGE_KEY, JSON.stringify({
    profile: otherWindow.profile, custom: newerCustom, appliedRequestId: otherWindow.id,
  }));
  state().setProfile("custom");
  assert.equal(state().appliedRequestId, otherWindow.id);
  assert.deepEqual(state().custom, newerCustom);
  state().acceptRequest(otherWindow, false);
  assert.equal(state().profile, "custom");
  window.localStorage.setItem(BACKGROUND_ACTIVITY_STORAGE_KEY, JSON.stringify({
    profile: "performance", custom: newerCustom, appliedRequestId: fast.id,
  }));
  state().setCustom({ refreshSeconds: 300 });
  assert.equal(state().appliedRequestId, fast.id);
  assert.equal(state().profile, "performance");
  notify();
  state().setProfile("custom");
  window.localStorage.setItem(BACKGROUND_ACTIVITY_STORAGE_KEY, JSON.stringify({
    profile: "custom", custom: newerCustom, appliedRequestId: fast.id,
  }));
  pending.shift()!(battery);
  await Promise.resolve();
  assert.equal(state().profile, "custom");
  assert.deepEqual(state().custom, newerCustom);
  state().setCustom({ refreshSeconds: 300 });
  window.localStorage.removeItem(BACKGROUND_ACTIVITY_STORAGE_KEY);
  notify();
  pending.shift()!({ ...fast, id: randomUUID() });
  await Promise.resolve();
  assert.deepEqual(state().custom, remoteCustom);
  notify();
  dispose();
  pending.shift()!(battery);
  await Promise.resolve();
  assert.equal(state().profile, "performance");
  assert.equal(notify, undefined);
});
