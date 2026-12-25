import assert from "node:assert/strict";
import { test } from "node:test";
import { createEngineBrokerNotificationGate, DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS, engineBrokerNotificationFor } from "../src/engine-broker-notifications.js";
import { appSettingsPatchSchema, appSettingsSchema } from "../src/validationAppSettings.js";

const base = { engineId: "ext-1", engineLabel: "Ollama", model: "m", reason: "r" };

test("refusal, stuck and unleased notify by default; routine events need the setting", () => {
  for (const type of ["refusal", "stuck", "unleased"] as const) assert.ok(engineBrokerNotificationFor({ ...base, type }, DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS));
  assert.equal(engineBrokerNotificationFor({ ...base, type: "drain" }, DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS), null);
  assert.ok(engineBrokerNotificationFor({ ...base, type: "drain" }, { enabled: true, includeRoutine: true }));
  assert.equal(engineBrokerNotificationFor({ ...base, type: "grant" }, { enabled: true, includeRoutine: true }), null);
  assert.equal(engineBrokerNotificationFor({ ...base, type: "stuck" }, { enabled: false, includeRoutine: true }), null);
});

test("the app settings default to the policy defaults and keep stored choices", () => {
  const empty = appSettingsSchema.parse({});
  assert.equal(empty.orvletEngineBrokerNotifications, true);
  assert.equal(empty.orvletEngineBrokerNotificationsIncludeRoutine, false);
  const stored = appSettingsSchema.parse({
    orvletEngineBrokerNotifications: false,
    orvletEngineBrokerNotificationsIncludeRoutine: true,
  });
  assert.equal(stored.orvletEngineBrokerNotifications, false);
  assert.equal(stored.orvletEngineBrokerNotificationsIncludeRoutine, true);
  const bad = appSettingsSchema.parse({
    orvletEngineBrokerNotifications: "yes",
    orvletEngineBrokerNotificationsIncludeRoutine: "yes",
  });
  assert.equal(bad.orvletEngineBrokerNotifications, true);
  assert.equal(bad.orvletEngineBrokerNotificationsIncludeRoutine, false);
  assert.deepEqual(DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS, { enabled: true, includeRoutine: false });
});

test("the patch schema accepts each broker notification switch on its own", () => {
  assert.equal(appSettingsPatchSchema.parse({ orvletEngineBrokerNotifications: false }).orvletEngineBrokerNotifications, false);
  assert.equal(
    appSettingsPatchSchema.parse({ orvletEngineBrokerNotificationsIncludeRoutine: true })
      .orvletEngineBrokerNotificationsIncludeRoutine,
    true,
  );
});

test("the gate suppresses repeats for 60 s", () => {
  let t = 0;
  const gate = createEngineBrokerNotificationGate(() => t);
  const n = engineBrokerNotificationFor({ ...base, type: "stuck", leaseId: "l" }, DEFAULT_ENGINE_BROKER_NOTIFICATION_SETTINGS)!;
  assert.equal(gate(n), true);
  t = 59_000;
  assert.equal(gate(n), false);
  t = 61_000;
  assert.equal(gate(n), true);
});
