// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/securityGuidanceSwitch.test.tsx
// specs/live-security-guidance.md: Settings → Command sandbox shows "Security guidance after edits" next to
// "Format after edits"; each switch reads and writes only its own flag through the system service.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { testDom } from "./domGlobals.js";

type View = { filePath: string; key: string | null; enabled: boolean; securityGuidance: boolean };
let state: View = { filePath: "/home/.orvlet/cli/auto-format.json", key: "/work/app", enabled: false, securityGuidance: false };
const updates: Record<string, unknown>[] = [];
const systemService = {
  getAutoFormatSettings: async () => state,
  setAutoFormatSettings: async (update: { enabled?: boolean; securityGuidance?: boolean }) => {
    updates.push(update);
    state = { ...state, ...(update.enabled === undefined ? {} : { enabled: update.enabled }), ...(update.securityGuidance === undefined ? {} : { securityGuidance: update.securityGuidance }) };
    return state;
  },
};
mock.module(new URL("../src/hooks/useWorkspaceServices.tsx", import.meta.url), {
  namedExports: {
    useWorkspaceServicesResolution: () => ({ rpcReady: true, services: { systemService } }),
    useOptionalBaseWorkspaceServices: () => null,
    useBaseWorkspaceServices: () => ({ systemService }),
    useWorkspaceServices: () => ({ systemService }),
  },
});
const { AutoFormatSettingsCard, TID_SETTINGS_AUTO_FORMAT_SWITCH, TID_SETTINGS_SECURITY_GUIDANCE_SWITCH } = await import("../src/settings/AutoFormatSettingsCard.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));

test("the security guidance switch reads and writes its own flag and leaves format-after-edits alone", async () => {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.body.append(container);
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OrvletIntlProvider><AutoFormatSettingsCard workspacePath="/work/app" /></OrvletIntlProvider>));
    await act(async () => pause());
    const guidance = () => container.querySelector<HTMLElement>(`[data-testid="${TID_SETTINGS_SECURITY_GUIDANCE_SWITCH}"]`)!;
    const format = () => container.querySelector<HTMLElement>(`[data-testid="${TID_SETTINGS_AUTO_FORMAT_SWITCH}"]`)!;
    assert.match(container.textContent ?? "", /Security guidance after edits/u);
    assert.match(container.textContent ?? "", /never blocks or reverts an edit/u);
    assert.equal(guidance().getAttribute("aria-checked"), "false");
    await act(async () => guidance().click());
    await act(async () => pause());
    assert.deepEqual(updates, [{ workspacePath: "/work/app", securityGuidance: true }], "only the guidance flag is sent");
    assert.equal(guidance().getAttribute("aria-checked"), "true");
    assert.equal(format().getAttribute("aria-checked"), "false", "format after edits stays off");
    await act(async () => format().click());
    await act(async () => pause());
    assert.deepEqual(updates[1], { workspacePath: "/work/app", enabled: true });
    assert.equal(guidance().getAttribute("aria-checked"), "true", "and turning formatting on keeps guidance on");
  } finally {
    await act(async () => root.unmount());
    container.remove();
  }
});
