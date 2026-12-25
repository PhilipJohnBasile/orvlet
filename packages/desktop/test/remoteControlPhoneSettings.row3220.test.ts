import assert from "node:assert/strict";
import test from "node:test";
import { notificationPreferencesPatchSchema } from "@orvlet/shared/notification-preferences";
import { createPhoneSettingsHandler } from "../src/main/remoteControl/remoteControlPhoneSettings.js";
import type { PhoneRouteContext } from "../src/main/remoteControl/remoteControlPhoneRoutes.js";

// Row 3220: on a profile that never stored notification preferences, the phone's Dock-bounce write
// must hand the Mac the complete, default-filled preferences object its patch validation requires.
// Before the fix the handler sent only { dockBounce }, the settings service threw, and the phone
// got a 500 ("Something went wrong on the Mac.").
test("row 3220: a fresh profile writes complete notification preferences from the phone", async () => {
  let stored: Record<string, unknown> = {};
  const patches: Array<Record<string, unknown>> = [];
  const handler = createPhoneSettingsHandler({
    read: async () => stored,
    update: async (patch) => {
      // The Mac's own validation, as the settings service applies it to this parent object.
      if (patch.notificationPreferences !== undefined) {
        notificationPreferencesPatchSchema.parse(patch.notificationPreferences);
      }
      patches.push(patch);
      stored = { ...stored, ...patch };
    },
    lockedKeys: async () => [],
    diagnostics: async () => [],
  });

  const device = {
    id: "phone-1",
    name: "Phone",
    tokenHash: "a".repeat(64),
    pairedAt: 0,
    lastSeenAt: null,
    scopes: ["settings:write"],
    phoneAccess: { workspace: false, schedules: false, settings: true, answerQuestions: false },
  };
  const context = (method: string, body?: unknown): PhoneRouteContext =>
    ({
      method,
      path: "phone/settings",
      url: new URL("https://127.0.0.1/api/v1/phone/settings"),
      device,
      signal: new AbortController().signal,
      readBody: async () => Buffer.alloc(0),
      readJson: async () => body,
    }) as PhoneRouteContext;

  const listed = await handler(context("GET"));
  assert.ok(listed);
  assert.equal(listed.status, 200);
  const fields = (listed.body as { fields: Array<{ key: string; value: unknown }> }).fields;
  assert.equal(
    fields.find((field) => field.key === "notificationPreferences.dockBounce")?.value,
    true,
    "the phone shows the effective default, not a blank, on a fresh profile",
  );

  const written = await handler(context("POST", { key: "notificationPreferences.dockBounce", value: false }));
  assert.equal(written?.status, 200, JSON.stringify(written?.body));
  assert.deepEqual(written?.body, { key: "notificationPreferences.dockBounce", value: false });
  assert.equal(patches.length, 1);
  const preferences = patches[0]!.notificationPreferences as Record<string, unknown>;
  assert.equal(preferences.dockBounce, false);
  assert.equal(preferences.version, 1);
  assert.deepEqual(Object.keys(preferences.levels as object).sort(), ["approvalNeeded", "error", "question", "taskFinished"]);
  assert.deepEqual(Object.keys(preferences.sounds as object).sort(), ["approvalNeeded", "error", "question", "taskFinished"]);
});
