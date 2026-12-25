// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/webSearchSettings.row1943.test.tsx
// specs/web-search.md, row 1943: the custom-provider search picker lists declaring providers, the
// typed ID is validated, and only Save writes the setting. No credential is ever sent by design.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { WebSearchSettings } from "@orvlet/shared";
import {
  providerSearchProblem,
  standaloneSearchProviders,
} from "../src/settings/webSearchProviderPicker.js";

const settingsValue = {
  webSearch: { backend: "provider", providerId: "first" } satisfies WebSearchSettings,
};
const updates: Array<{ webSearch?: WebSearchSettings }> = [];
const view = {
  revision: 1,
  providerTemplates: [],
  providerOrder: ["first", "second"],
  providers: [
    {
      providerId: "first",
      providerName: "First Search",
      enabled: true,
      executable: true,
      effectiveConfig: { api: { standaloneWebSearch: { url: "http://127.0.0.1:9999/search" } } },
      models: [],
      issues: [],
    },
    {
      providerId: "second",
      providerName: "No Search",
      enabled: true,
      executable: true,
      effectiveConfig: { api: {} },
      models: [],
      issues: [],
    },
  ],
};

mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    ...await import("../src/hooks/useSettingService.js"),
    useSettings: () => ({
      settings: settingsValue,
      update: async (patch: { webSearch?: WebSearchSettings }) => {
        updates.push(patch);
        settingsValue.webSearch = patch.webSearch ?? settingsValue.webSearch;
      },
    }),
    useOptionalSettingsSnapshot: () => settingsValue,
    useOptionalSettingsUpdate: () => async () => undefined,
    useRecentProjects: () => ({ projects: [], setProjects: () => undefined }),
  },
});
mock.module(new URL("../src/hooks/useProviderSettingsView.ts", import.meta.url), {
  namedExports: {
    useProviderSettingsServiceView: () => ({ state: { status: "ready", view }, reload: () => undefined }),
  },
});
mock.module(new URL("../src/hooks/useServices.tsx", import.meta.url), {
  namedExports: {
    useServices: () => ({
      providerSettingsService: { getView: async () => view, onDidChange: () => ({ dispose: () => undefined }) },
      credentialService: { save: async () => undefined, delete: async () => undefined },
    }),
    useOptionalServices: () => null,
    ServiceProvider: ({ children }: { children: React.ReactNode }) => children,
  },
});

const { WebSearchSection } = await import("../src/settings/WebSearchSection.js");

const pause = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 20)); });
const q = (id: string) => document.querySelector(`[data-testid="${id}"]`) as HTMLElement | null;
const type = (el: Element, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(el, value);
  el.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};

test("only declaring providers are pickable and no credential is described", () => {
  const declaring = standaloneSearchProviders(view.providers as never);
  assert.deepEqual(declaring.map((provider) => provider.id), ["first"]);
  assert.equal(declaring[0]!.url, "http://127.0.0.1:9999/search");
  assert.deepEqual(providerSearchProblem("first", declaring), {});
  assert.match(providerSearchProblem("ghost", declaring).warning ?? "", /currently declares/u);
  assert.match(providerSearchProblem("bad id", declaring).error ?? "", /cannot contain spaces/u);
  assert.match(providerSearchProblem("", declaring).error ?? "", /Choose or enter/u);
});

test("the Settings row validates the typed ID and saves only on Save", async () => {
  const host = document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => { root.render(<WebSearchSection />); });
  await pause();
  assert.ok(q("settings-web-search-provider-picker"), "the picker is shown for the provider backend");
  const input = q("settings-web-search-provider-id") as HTMLInputElement;
  assert.equal(input.value, "first");
  assert.match(document.body.textContent ?? "", /No credential is sent to this endpoint/u);

  await act(async () => { type(input, "ghost"); });
  assert.equal((q("settings-web-search-provider-id-save") as HTMLButtonElement).disabled, false);
  assert.match(document.body.textContent ?? "", /currently declares a standalone search endpoint/u);

  await act(async () => { type(input, "bad id"); });
  assert.equal((q("settings-web-search-provider-id-save") as HTMLButtonElement).disabled, true);
  assert.equal(input.getAttribute("aria-invalid"), "true");
  assert.match(document.body.textContent ?? "", /cannot contain spaces/u);

  await act(async () => { type(input, "ghost"); });
  await act(async () => { (q("settings-web-search-provider-id-save") as HTMLButtonElement).click(); });
  await pause();
  assert.deepEqual(updates.at(-1)?.webSearch?.providerId, "ghost");
  assert.equal(updates.at(-1)?.webSearch?.backend, "provider", "the backend is unchanged");
  assert.equal(input.value, "ghost");
  await act(async () => { root.unmount(); });
});
