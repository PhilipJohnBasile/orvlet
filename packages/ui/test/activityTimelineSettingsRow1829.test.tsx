// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/activityTimelineSettingsRow1829.test.tsx
// specs/browser-pane-refresh-2026-10.md, row 1829: Settings → Computer Use → Activity timeline.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  activityMemories,
  deleteActivity,
  normalizeActivityPolicy,
  recordActivity,
  searchActivity,
  type ActivityDeleteScope,
  type ActivityEvent,
  type ActivityPolicy,
  type ActivityTimelineState,
  type IPlatformService,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ActivityTimelineSettingsGroup } from "../src/settings/ActivityTimelineSettings.js";

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 15)); });
const setValue = (input: HTMLInputElement, value: string) => {
  Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};

function platformWithTimeline() {
  let policy: ActivityPolicy = normalizeActivityPolicy(undefined);
  let events: ActivityEvent[] = [];
  let counter = 0;
  const listeners = new Set<() => void>();
  const calls: string[] = [];
  const state = (): ActivityTimelineState => ({ policy, recording: policy.enabled && !policy.paused && (policy.includedApps.length > 0 || policy.includedSites.length > 0), eventCount: events.length });
  const notify = () => listeners.forEach((listener) => listener());
  const activityTimeline = {
    view: async (query?: { text?: string }) => ({ state: state(), events: searchActivity(events, query?.text ?? ""), memories: activityMemories(events, 0) }),
    setPolicy: async (patch: Partial<ActivityPolicy>) => { calls.push(`policy:${JSON.stringify(patch)}`); policy = normalizeActivityPolicy({ ...policy, ...patch }); notify(); return state(); },
    delete: async (scope: ActivityDeleteScope) => { calls.push(`delete:${scope.kind}`); events = deleteActivity(events, scope); notify(); return state(); },
    onChanged: (callback: () => void) => { listeners.add(callback); return () => listeners.delete(callback); },
  };
  return {
    platform: { activityTimeline } as unknown as IPlatformService,
    calls,
    visit: (url: string, title: string, at: number) => { events = recordActivity(events, policy, { kind: "site-visit", url, title, at }, () => `e${++counter}`); notify(); },
  };
}

const q = (testId: string) => testDom.window.document.querySelector<HTMLElement>(`[data-testid=${testId}]`);

test("the activity timeline is off until switched on; apps and sites are included, paused, searched and deleted", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  const h = platformWithTimeline();
  try {
    await act(async () => root.render(<PlatformProvider platform={h.platform}><ActivityTimelineSettingsGroup /></PlatformProvider>));
    await flush();
    assert.match(q("settings-activity-status")!.textContent ?? "", /Off\. Nothing is recorded/u);
    assert.equal(q("settings-activity-enabled")!.getAttribute("aria-checked"), "false");
    assert.equal(q("settings-activity-pause"), null, "no pause control while off");

    await act(async () => { q("settings-activity-enabled")!.click(); });
    await flush();
    assert.match(q("settings-activity-status")!.textContent ?? "", /no app or website is included yet/u);

    const include = async (testId: string, value: string) => {
      const input = q(testId)!.querySelector<HTMLInputElement>("input")!;
      await act(async () => setValue(input, value));
      await act(async () => { input.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
      await flush();
    };
    await include("settings-activity-apps", "Xcode");
    await include("settings-activity-sites", "docs.example.com");
    assert.match(q("settings-activity-status")!.textContent ?? "", /Recording/u);
    assert.ok(q("settings-activity-apps")!.textContent?.includes("Xcode"));
    assert.ok(q("settings-activity-sites")!.textContent?.includes("docs.example.com"));

    await act(async () => { h.visit("https://docs.example.com/install", "Install guide", 1_000); h.visit("https://docs.example.com/api", "API reference", 400_000); });
    await flush();
    assert.equal(q("settings-activity-events")!.querySelectorAll("li").length, 2);
    assert.match(q("settings-activity-memories")!.textContent ?? "", /Visited docs\.example\.com 2 times/u);

    await act(async () => setValue(q("settings-activity-search") as HTMLInputElement, "install"));
    await flush();
    assert.equal(q("settings-activity-events")!.querySelectorAll("li").length, 1);
    await act(async () => setValue(q("settings-activity-search") as HTMLInputElement, ""));
    await flush();

    await act(async () => { q("settings-activity-pause")!.click(); });
    await flush();
    assert.match(q("settings-activity-status")!.textContent ?? "", /Paused/u);
    assert.equal(q("settings-activity-pause")!.textContent, "Resume");
    await act(async () => { h.visit("https://docs.example.com/new", "New", 500_000); });
    await flush();
    assert.equal(q("settings-activity-events")!.querySelectorAll("li").length, 2, "paused records nothing");

    await act(async () => { q("settings-activity-events")!.querySelector("button")!.click(); });
    await flush();
    assert.equal(q("settings-activity-events")!.querySelectorAll("li").length, 1, "one entry deleted");
    await act(async () => { q("settings-activity-delete-all")!.click(); });
    await flush();
    assert.equal(q("settings-activity-events")!.querySelectorAll("li").length, 0);
    assert.ok(["delete:event", "delete:all"].every((call) => h.calls.includes(call)));
    assert.ok(q("settings-activity-delete-hour") && q("settings-activity-delete-day"));
  } finally {
    await act(async () => root.unmount());
  }
});

test("the group is absent where the platform has no activity timeline", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<PlatformProvider platform={{} as IPlatformService}><ActivityTimelineSettingsGroup /></PlatformProvider>));
    assert.equal(q("settings-activity-timeline"), null);
  } finally {
    await act(async () => root.unmount());
  }
});
