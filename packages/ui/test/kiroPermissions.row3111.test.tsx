import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { TooltipProvider } from "../src/components/ui/tooltip.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

mock.module(new URL("../src/hooks/useCommandSandboxSettings.ts", import.meta.url), { namedExports: { useCommandSandboxSettings: () => ({ view: null }) } });
mock.module(new URL("../src/shortcuts/useShortcutBindings.ts", import.meta.url), { namedExports: { useShortcutCommandLabel: () => "", useEffectiveShortcutBindings: () => ({}) } });
mock.module(new URL("../src/v4/composer/toolbarShortcuts.ts", import.meta.url), { namedExports: { useToolbarShortcutBindings: () => {}, getNextCycledModeValue: () => undefined } });
const { V4ComposerModeSwitch } = await import("../src/v4/composer/V4ComposerModeControls.js");

test("reported Kiro task modes render Supervised and Full access, excluding unsupported modes", async () => {
  const host = document.createElement("div"); document.body.append(host);
  const root = createRoot(host);
  const selected: string[] = [];
  const props = { workspacePath: "/kiro", taskPermissionModes: ["build", "yolo"], draftConfig: { mode: "build" }, activeConfigPicker: "mode", onConfigPickerOpenChange() {}, onSwitchMode: (value: string) => { selected.push(value); } };
  try {
    await act(async () => root.render(<OrvletIntlProvider><TooltipProvider><V4ComposerModeSwitch {...props as any} /></TooltipProvider></OrvletIntlProvider>));
    const rows = [...document.querySelectorAll('[role="menuitemradio"]')];
    assert.deepEqual(rows.map(row => row.textContent?.includes("Supervised") ? "Supervised" : row.textContent?.includes("Full access") ? "Full access" : row.textContent), ["Supervised", "Full access"]);
    await act(async () => (rows[1] as HTMLElement).click());
    assert.deepEqual(selected, ["yolo"]);
    await act(async () => root.render(<OrvletIntlProvider><TooltipProvider><V4ComposerModeSwitch {...{...props, draftConfig:{mode:"edit"}} as any} /></TooltipProvider></OrvletIntlProvider>));
    assert.match(host.textContent ?? "", /Choose access/u, "a retained unsupported mode leaves a reachable correction control");
    assert.equal(document.querySelectorAll('[role="menuitemcheckbox"]').length, 0, "unsupported Plan is not offered");
    await act(async () => root.render(<OrvletIntlProvider><TooltipProvider><V4ComposerModeSwitch {...{...props, draftConfig:{mode:"build", planEnabled:true}} as any} /></TooltipProvider></OrvletIntlProvider>));
    assert.deepEqual(selected, ["yolo", "plan-off"], "retained unsupported Plan is cleared through the draft owner");
  } finally { await act(async () => root.unmount()); host.remove(); }
});
