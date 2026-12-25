import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { normalizeAppearancePreferences } from "@orvlet/shared/appearance-preferences";
import { MessageTimestamp, TurnCompletionTimestamp } from "../src/v4/MessageTimestamp.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

test("render and remount use the loaded format, exact ISO instant and explicit completion label", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const at = new Date(2026, 8, 30, 23, 5).getTime();
  for (const format of ["12-hour", "24-hour"] as const) {
    const root = createRoot(container);
    const stored = JSON.stringify({ appearancePreferences: normalizeAppearancePreferences({ messageTimeFormat: format }) });
    const services = { settingService: { get: async () => JSON.parse(stored) } } as unknown as IServiceAccessor;
    try {
      await act(async () => root.render(<ServiceProvider services={services}><OrvletIntlProvider>
        <MessageTimestamp timestamp={at} />
        <MessageTimestamp timestamp={at + 1000} label="Completed" />
        <MessageTimestamp timestamp={0} />
        <MessageTimestamp />
      </OrvletIntlProvider></ServiceProvider>));
      const times = [...container.querySelectorAll("time")];
      assert.equal(times.length, 2);
      assert.equal(times[0]!.dateTime, new Date(at).toISOString());
      assert.match(times[0]!.textContent!, format === "12-hour" ? /11:05/u : /23:05/u);
      assert.match(times[1]!.textContent!, /^Completed /u);
      assert.match(times[0]!.title, /2026/u);
      assert.equal(times[0]!.getAttribute("aria-label"), times[0]!.title);
    } finally { await act(async () => root.unmount()); }
  }
});

test("Appearance time-format control updates the existing owner and immediately refreshes timestamps", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const { AppearancePreferencesGroup } = await import("../src/settings/AppearancePreferencesGroup.js");
  const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  let settings = { appearancePreferences: normalizeAppearancePreferences({ messageTimeFormat: "12-hour", codeFont: "menlo" }) };
  const updates: unknown[] = [];
  const services = { settingService: {
    get: async () => structuredClone(settings),
    update: async (patch: Partial<typeof settings>) => { updates.push(patch); settings = { ...settings, ...patch }; },
  } } as unknown as IServiceAccessor;
  const platform = {} as import("@orvlet/shared").IPlatformService;
  try {
    await act(async () => root.render(<ServiceProvider services={services}><PlatformProvider platform={platform}><OrvletIntlProvider>
      <AppearancePreferencesGroup />
      <MessageTimestamp timestamp={new Date(2026, 8, 30, 23, 5).getTime()} />
    </OrvletIntlProvider></PlatformProvider></ServiceProvider>));
    const trigger = container.querySelector<HTMLElement>('[aria-label="Message time format"]')!;
    assert.ok(trigger);
    await act(async () => trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((e) => e.textContent === "24-hour");
    assert.ok(option, "reachable 24-hour option");
    await act(async () => option.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })));
    assert.equal(settings.appearancePreferences.messageTimeFormat, "24-hour");
    assert.equal(settings.appearancePreferences.codeFont, "menlo");
    assert.equal(updates.length, 1);
    assert.match(container.querySelector("time")!.textContent!, /23:05/u);
  } finally { await act(async () => root.unmount()); }
});

test("terminal turn footer covers reply-free success/failure while running and unknown history stay absent", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OrvletIntlProvider>
      <TurnCompletionTimestamp header={{ state: "running", recordedEndedAt: 1720000000000 }} />
      <TurnCompletionTimestamp header={{ state: "completedSuccess" }} />
      <TurnCompletionTimestamp header={{ state: "completedSuccess", recordedEndedAt: 1720000000000 }} />
      <TurnCompletionTimestamp header={{ state: "failed", recordedEndedAt: 1720000001000 }} />
    </OrvletIntlProvider>));
    const times = [...container.querySelectorAll("time")];
    assert.equal(times.length, 2);
    assert.match(times[0]!.textContent!, /^Answer completed /u);
    assert.match(times[1]!.textContent!, /^Ended /u);
  } finally { await act(async () => root.unmount()); }
});
