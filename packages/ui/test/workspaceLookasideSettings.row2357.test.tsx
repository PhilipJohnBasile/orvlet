// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/workspaceLookasideSettings.row2357.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { WorkspaceLookasideSettingsGroup } from "../src/settings/WorkspaceLookasideSettingsGroup.js";

test("local consent requires approved non-secret text and confirmation; revoke uses existing settings/platform path", async () => {
  let settings: any = { workspaceLookaside: {} }; const writes: any[] = []; const syncs: any[] = [];
  const services = { settingService: { get: async () => settings, update: async (patch: any) => {
    writes.push(patch); settings = { workspaceLookaside: { ...settings.workspaceLookaside, ...patch.workspaceLookaside } };
  } }, broadcastService: { broadcast: async () => undefined }, orvletAgentService: {} };
  const platform = { syncAppSettings: (patch: any) => syncs.push(patch) };
  const root = createRoot(testDom.window.document.getElementById("root")!);
  const render = async (remote = false) => act(async () => root.render(<PlatformProvider platform={platform as never}><ServiceProvider services={services as never}>
    <WorkspaceLookasideSettingsGroup workspacePath="/fixture" remote={remote} />
  </ServiceProvider></PlatformProvider>));
  const button = (label: string) => [...testDom.window.document.querySelectorAll("button")].find((button) => button.textContent === label)!;
  try {
    await render(); await act(async () => { await Promise.resolve(); });
    assert.equal(button("Approve text and enable").disabled, true);
    const textarea = testDom.window.document.querySelector("textarea")!;
    const checkbox = testDom.window.document.querySelector<HTMLInputElement>('input[type="checkbox"]')!;
    const type = async (text: string) => act(async () => {
      Object.getOwnPropertyDescriptor(testDom.window.HTMLTextAreaElement.prototype, "value")!.set!.call(textarea, text);
      textarea.dispatchEvent(new Event("input", { bubbles: true }));
    });
    await type("sk-1234567890abcdefghijklmnop");
    await act(async () => checkbox.click());
    assert.equal(button("Approve text and enable").disabled, true);
    assert.match(testDom.window.document.body.textContent!, /Remove credentials/u);
    await type("Approved reusable non-secret prose.");
    assert.equal(checkbox.checked, false, "editing invalidates the confirmation");
    await act(async () => checkbox.click());
    await act(async () => button("Approve text and enable").click());
    assert.equal(writes.length, 1); assert.equal(syncs.length, 1);
    assert.deepEqual(writes[0].workspaceLookaside["/fixture"].approvedText, ["Approved reusable non-secret prose."]);
    assert.equal(textarea.value, "");
    await act(async () => button("Revoke approval").click());
    assert.equal(writes[1].workspaceLookaside["/fixture"].enabled, false);
    assert.deepEqual(writes[1].workspaceLookaside["/fixture"].approvedText, []);
    await render(true);
    assert.equal(testDom.window.document.querySelector("textarea"), null);
    assert.match(testDom.window.document.body.textContent!, /Select a local workspace/u);
  } finally { await act(async () => root.unmount()); }
});
