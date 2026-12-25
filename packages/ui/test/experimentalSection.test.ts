import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import test from "node:test";
import { act, createElement, Fragment } from "react";
import {
  appSettingsPatchSchema,
  EXPERIMENTAL_FEATURES,
  resolveDynamicWorkflowClientConfig,
} from "@orvlet/shared";
import { settingsHarness } from "./settingsUiHarness.js";

// specs/experimental-features.md

async function waitFor(check: () => boolean) {
  const end = Date.now() + 5000;
  while (!check() && Date.now() < end) await act(async () => new Promise(resolve => setTimeout(resolve, 20)));
  assert.ok(check(), "Settings state reached the expected value");
}

test("every experimental entry is a boolean settings key", () => {
  for (const feature of EXPERIMENTAL_FEATURES) {
    assert.equal(appSettingsPatchSchema.shape[feature.settingKey].safeParse(true).success, true);
    assert.equal(appSettingsPatchSchema.shape[feature.settingKey].safeParse("yes").success, false);
  }
});

test("switching Dynamic workflows in Experimental changes the Host's workflow gate", async () => {
  const env = await settingsHarness(
    async () => (await import("../src/settings/ExperimentalSection.js")).ExperimentalSection,
  );
  const gate = async () =>
    resolveDynamicWorkflowClientConfig({
      env: {},
      settingEnabled: (await env.settingService.get()).dynamicWorkflowsEnabled,
    }).enabled;
  const switchState = () =>
    document
      .querySelector('[data-testid="settings-experimental-dynamic-workflows"]')
      ?.getAttribute("aria-checked");
  try {
    await waitFor(() => document.querySelector<HTMLButtonElement>('[data-testid="settings-experimental-dynamic-workflows"]')?.disabled === false);
    assert.equal(switchState(), "true");
    assert.equal(await gate(), true);

    await env.click("settings-experimental-dynamic-workflows");
    await waitFor(() => switchState() === "false");
    const stored = JSON.parse(await readFile(env.settingsFile, "utf8")) as {
      dynamicWorkflowsEnabled?: boolean;
    };
    assert.equal(stored.dynamicWorkflowsEnabled, false);
    assert.equal(await gate(), false);
    assert.equal(switchState(), "false");

    await env.click("settings-experimental-dynamic-workflows");
    await waitFor(() => switchState() === "true");
    assert.equal(await gate(), true);
    assert.equal(switchState(), "true");
  } finally {
    await env.dispose();
  }
});


test("the workspace tools switch restores the saved Taste profile when re-enabled", async () => {
  const env = await settingsHarness(async () => {
    const { ExperimentalSection } = await import("../src/settings/ExperimentalSection.js");
    const { TasteProfileSettings } = await import("../src/settings/TasteProfileSettings.js");
    return () => createElement(Fragment, null, createElement(ExperimentalSection), createElement(TasteProfileSettings));
  });
  const panel = () => document.querySelector('[data-testid="taste-profile-settings"]');
  const toggle = "settings-experimental-workspace-tools";
  const profile = { paused: true, signals: 17 };
  try {
    await waitFor(() => document.querySelector<HTMLButtonElement>('[data-testid="settings-experimental-workspace-tools"]')?.disabled === false);
    await env.settingService.update({ tasteProfile: profile });
    assert.equal((await env.settingService.get()).experimentalWorkspaceTools, false);
    assert.equal(panel(), null);
    await env.click(toggle);
    await waitFor(() => panel() !== null);
    const saved = (await env.settingService.get()).tasteProfile;
    assert.equal(saved?.signals, 17);
    assert.equal(saved?.paused, true);
    await env.click(toggle);
    await waitFor(() => panel() === null);
    assert.deepEqual((await env.settingService.get()).tasteProfile, saved);
    await env.click(toggle);
    await waitFor(() => panel() !== null);
    assert.deepEqual((await env.settingService.get()).tasteProfile, saved);
  } finally {
    await env.dispose();
  }
});
