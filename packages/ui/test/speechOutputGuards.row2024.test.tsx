// Settings → Voice → Speech output guards (row 2024,
// specs/local-speech-output-guards-row-2024.md): the toggle, calibrated thresholds, redraw bounds and
// delivery-control allowlist save through the settings patch; invalid numbers and control names are
// refused in place.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/speechOutputGuards.row2024.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import type { AppSettings } from "@orvlet/shared";
import { appSettingsPatchSchema } from "../../shared/src/validationAppSettings.js";
import { SpeechOutputGuardsSubsection, parseAllowedControls } from "../src/settings/SpeechOutputGuardsRows.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 0));

async function type(testId: string, value: string) {
  const field = testDom.window.document.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(field, `missing ${testId}`);
  await act(async () => {
    Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!.call(field, value);
    field.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
}

async function blur(testId: string) {
  const field = testDom.window.document.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`);
  assert.ok(field, `missing ${testId}`);
  await act(async () => {
    field.dispatchEvent(new testDom.window.FocusEvent("focusout", { bubbles: true }));
    await pause();
  });
}

function value(testId: string): string | null {
  return testDom.window.document.querySelector<HTMLInputElement>(`[data-testid="${testId}"]`)?.value ?? null;
}

function Harness({ initial, saved }: { initial: Partial<AppSettings>; saved: Array<Partial<AppSettings>> }) {
  const [settings, setSettings] = useState(initial);
  return (
    <SpeechOutputGuardsSubsection
      settings={settings}
      save={async (patch) => {
        saved.push(patch);
        setSettings((current) => ({ ...current, ...patch }));
      }}
    />
  );
}

test("row 2024: speech output guards are off by default, then save the calibrated settings", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const saved: Array<Partial<AppSettings>> = [];
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<Harness initial={{}} saved={saved} />);
    });
    const toggle = testDom.window.document.querySelector<HTMLElement>('[data-testid="settings-speech-guard-enabled"]');
    assert.ok(toggle);
    assert.equal(toggle.getAttribute("aria-checked"), "false");
    assert.equal(testDom.window.document.querySelector<HTMLInputElement>('[data-testid="settings-speech-guard-silence-dbfs"]')?.disabled, true);
    assert.equal(value("settings-speech-guard-silence-dbfs"), "-40");
    assert.equal(value("settings-speech-guard-silence-ms"), "1000");
    assert.equal(value("settings-speech-guard-short-ratio"), "0.3");
    assert.equal(value("settings-speech-guard-pitch-semintones"), "6");
    assert.equal(value("settings-speech-guard-max-redraws"), "2");
    assert.equal(value("settings-speech-guard-budget-ms"), "15000");

    await act(async () => {
      toggle.click();
      await pause();
    });
    assert.deepEqual(saved, [{ speechOutputGuardsEnabled: true }]);
    assert.equal(testDom.window.document.querySelector<HTMLInputElement>('[data-testid="settings-speech-guard-silence-dbfs"]')?.disabled, false);

    await type("settings-speech-guard-silence-dbfs", "-35");
    await blur("settings-speech-guard-silence-dbfs");
    assert.deepEqual(saved.at(-1), { speechOutputSilenceDbfs: -35 });
    assert.equal(value("settings-speech-guard-silence-dbfs"), "-35");

    await type("settings-speech-guard-silence-ms", "450");
    await blur("settings-speech-guard-silence-ms");
    assert.deepEqual(saved.at(-1), { speechOutputSilenceMs: 450 });

    await type("settings-speech-guard-short-ratio", "0.6");
    await blur("settings-speech-guard-short-ratio");
    assert.deepEqual(saved.at(-1), { speechOutputShortReplyRatio: 0.6 });

    await type("settings-speech-guard-pitch-semintones", "4");
    await blur("settings-speech-guard-pitch-semintones");
    assert.deepEqual(saved.at(-1), { speechOutputPitchJumpSemitones: 4 });

    await type("settings-speech-guard-max-redraws", "1");
    await blur("settings-speech-guard-max-redraws");
    assert.deepEqual(saved.at(-1), { speechOutputMaxRedraws: 1 });

    await type("settings-speech-guard-budget-ms", "8000");
    await blur("settings-speech-guard-budget-ms");
    assert.deepEqual(saved.at(-1), { speechOutputRedrawBudgetMs: 8_000 });

    await type("settings-speech-guard-controls", "Whispers, softly");
    await blur("settings-speech-guard-controls");
    assert.deepEqual(saved.at(-1), { speechOutputAllowedControls: ["whispers", "softly"] });
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("row 2024: an out-of-range threshold and a malformed control are refused, not saved", async () => {
  testDom.window.HTMLElement.prototype.scrollIntoView = () => {};
  const saved: Array<Partial<AppSettings>> = [];
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => {
      root.render(<Harness initial={{ speechOutputGuardsEnabled: true }} saved={saved} />);
    });
    const before = saved.length;
    await type("settings-speech-guard-silence-dbfs", "-100");
    await blur("settings-speech-guard-silence-dbfs");
    assert.equal(saved.length, before);
    assert.ok(testDom.window.document.querySelector('[role="alert"]'));

    await type("settings-speech-guard-controls", "whispers, not a [control]");
    await blur("settings-speech-guard-controls");
    assert.equal(saved.length, before);
    const alerts = [...testDom.window.document.querySelectorAll('[role="alert"]')].map((alert) => alert.textContent ?? "");
    assert.ok(alerts.some((text) => /Not a control name/.test(text)), alerts.join(" | "));
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});

test("row 2024: allowed controls parse to lower-case unique names", () => {
  assert.deepEqual(parseAllowedControls(" Whispers, soft voice, whispers,  , bad![x] "), {
    controls: ["whispers", "soft voice"],
    invalid: ["bad![x]"],
  });
});

test("row 2024: the stored-settings schema keeps the guard ranges and drops invalid values", () => {
  const parsed = appSettingsPatchSchema.parse({
    speechOutputGuardsEnabled: true,
    speechOutputSilenceDbfs: -35,
    speechOutputSilenceMs: 450,
    speechOutputShortReplyRatio: 0.6,
    speechOutputPitchJumpSemitones: 4,
    speechOutputMaxRedraws: 1,
    speechOutputRedrawBudgetMs: 8_000,
    speechOutputAllowedControls: ["whispers", "soft voice"],
  });
  assert.equal(parsed.speechOutputSilenceDbfs, -35);
  assert.equal(parsed.speechOutputSilenceMs, 450);
  assert.deepEqual(parsed.speechOutputAllowedControls, ["whispers", "soft voice"]);
  assert.equal(appSettingsPatchSchema.safeParse({ speechOutputSilenceDbfs: -100 }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ speechOutputMaxRedraws: 9 }).success, false);
  assert.equal(appSettingsPatchSchema.safeParse({ speechOutputAllowedControls: ["bad[x]"] }).success, false);
});
