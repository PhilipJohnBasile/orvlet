// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --experimental-test-module-mocks --test packages/ui/test/pleRowCache.row2533.test.tsx
// Row 2533: the streamed embedding-table cache has a Settings control with a size and an off mode,
// and changing it writes only the cache preference.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { mock } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";

const updates: Array<Record<string, unknown>> = [];
let settings: Record<string, unknown> = { orvletEnginePleRowCacheMiB: 64 };

mock.module(new URL("../src/hooks/useSettingService.ts", import.meta.url), {
  namedExports: {
    useSettings: () => ({
      settings,
      loading: false,
      update: async (patch: Record<string, unknown>) => {
        updates.push(patch);
        settings = { ...settings, ...patch };
      },
    }),
    useOptionalSettingsSnapshot: () => settings,
    useOptionalSettingsUpdate: () => async () => undefined,
    useRecentProjects: () => ({ projects: [], setProjects: () => undefined }),
  },
});
mock.module(new URL("../src/i18n/IntlProvider.tsx", import.meta.url), {
  namedExports: {
    useOrvletIntl: () => ({
      intl: {
        formatMessage: ({ id }: { id: string }) =>
          ({
            "settings.modelLibrary.pleRowCache": "Streamed embedding-table cache",
            "settings.modelLibrary.pleRowCacheDescription": "Size of the bounded row cache, or off.",
            "settings.modelLibrary.pleRowCacheOff": "Off (load whole table)",
          })[id] ?? id,
      },
    }),
    OrvletIntlProvider: ({ children }: { children: React.ReactNode }) => children,
    useIntl: () => ({ formatMessage: ({ id }: { id: string }) => id }),
  },
});

const { EnginePleRowCacheRow } = await import("../src/settings/model-library/EnginePleRowCacheRow.js");

const q = <T extends Element>(id: string) => document.querySelector(`[data-testid="${id}"]`) as T | null;

async function render() {
  const host = testDom.window.document.getElementById("root")!;
  const root = createRoot(host);
  await act(async () => {
    root.render(<EnginePleRowCacheRow />);
  });
  return root;
}

async function openAndPick(labelMatch: RegExp) {
  const trigger = q<HTMLButtonElement>("engine-ple-row-cache-select")!;
  await act(async () => {
    trigger.focus();
    trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
  });
  const option = [...testDom.window.document.querySelectorAll<HTMLElement>('[role="option"]')].find((el) =>
    labelMatch.test(el.textContent ?? ""),
  );
  assert.ok(option, `missing option matching ${labelMatch}`);
  await act(async () => {
    option.click();
  });
}

test("row 2533: the control shows the saved size and lists off", async () => {
  settings = { orvletEnginePleRowCacheMiB: 64 };
  const root = await render();
  try {
    const trigger = q<HTMLButtonElement>("engine-ple-row-cache-select");
    assert.ok(trigger, "the cache control is rendered");
    assert.match(trigger.textContent ?? "", /64 MiB/u);
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }));
    });
    const optionsText = [...testDom.window.document.querySelectorAll('[role="option"]')]
      .map((el) => el.textContent ?? "")
      .join(" | ");
    assert.match(optionsText, /Off \(load whole table\)/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2533: a 256 MiB choice above the default is saved", async () => {
  settings = {};
  updates.length = 0;
  const root = await render();
  try {
    await openAndPick(/256 MiB/u);
    assert.deepEqual(updates, [{ orvletEnginePleRowCacheMiB: 256 }]);
  } finally {
    await act(async () => root.unmount());
  }
});

test("row 2533: choosing off stores zero, not an absent preference", async () => {
  settings = { orvletEnginePleRowCacheMiB: 64 };
  updates.length = 0;
  const root = await render();
  try {
    await openAndPick(/Off \(load whole table\)/u);
    assert.deepEqual(updates, [{ orvletEnginePleRowCacheMiB: 0 }]);
  } finally {
    await act(async () => root.unmount());
  }
});
