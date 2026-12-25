// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/browserAddressHistoryRow1800.test.tsx
// specs/browser-pane-refresh-2026-10.md, row 1800: address-bar suggestions and the Settings history group.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act, useState } from "react";
import { createRoot } from "react-dom/client";
import { recordBrowserVisit, type BrowserHistoryEntry, type BrowserHistoryRange, type IPlatformService } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { BrowserAddressInput } from "../src/browser-use/BrowserAddressInput.js";
import { BrowserHistorySettingsGroup } from "../src/settings/BrowserHistorySettingsGroup.js";

const flush = () => act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });

function historyPlatform(initial: BrowserHistoryEntry[]) {
  let entries = initial;
  const listeners = new Set<() => void>();
  const calls: string[] = [];
  const notify = () => listeners.forEach((listener) => listener());
  const browserHistory = {
    list: async () => entries,
    record: async () => undefined,
    setTitle: async () => undefined,
    remove: async (url: string) => { calls.push(`remove:${url}`); entries = entries.filter((entry) => entry.url !== url); notify(); },
    clearRange: async (range: BrowserHistoryRange) => { calls.push(`clear:${range}`); if (range === "all") entries = []; notify(); },
    onChanged: (callback: () => void) => { listeners.add(callback); return () => listeners.delete(callback); },
  };
  return { platform: { browserHistory } as unknown as IPlatformService, calls };
}

function sample(): BrowserHistoryEntry[] {
  let entries: BrowserHistoryEntry[] = [];
  entries = recordBrowserVisit(entries, { url: "https://docs.example.com/guide", title: "Example guide", at: 1_000 });
  entries = recordBrowserVisit(entries, { url: "https://other.dev/", title: "Other", at: 2_000 });
  return entries;
}

const setValue = (input: HTMLInputElement, value: string) => {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
};

test("the address bar suggests pages from the browser's own history and opens the chosen page", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const { platform } = historyPlatform(sample());
  const picked: string[] = [];
  const typed: string[] = [];
  const root = createRoot(container);
  let pageSet: (value: string) => void = () => undefined;
  const Harness = () => {
    const [value, setValueState] = useState("");
    pageSet = setValueState;
    return (
      <PlatformProvider platform={platform}>
        <OrvletIntlProvider>
          <BrowserAddressInput value={value} testId="addr" placeholder="x" onChange={(next) => { typed.push(next); setValueState(next); }} onPickSuggestion={(entry) => picked.push(entry.url)} />
        </OrvletIntlProvider>
      </PlatformProvider>
    );
  };
  try {
    await act(async () => root.render(<Harness />));
    const input = container.querySelector<HTMLInputElement>("[data-testid=addr]")!;
    await act(async () => { input.dispatchEvent(new testDom.window.FocusEvent("focusin", { bubbles: true })); });
    await flush();
    assert.equal(container.querySelector("[data-testid=browser-address-suggestions]"), null, "nothing is suggested for empty text");
    await act(async () => setValue(input, "exam"));
    await flush();
    const options = [...container.querySelectorAll("[data-testid=browser-address-suggestions] li")];
    assert.equal(options.length, 1);
    assert.match(options[0]!.textContent ?? "", /Example guide/u);
    await act(async () => {
      options[0]!.querySelector("button")!.dispatchEvent(new testDom.window.MouseEvent("mousedown", { bubbles: true, cancelable: true }));
    });
    assert.deepEqual(picked, ["https://docs.example.com/guide"]);
    await act(async () => setValue(input, "zzz"));
    await flush();
    assert.equal(container.querySelector("[data-testid=browser-address-suggestions]"), null, "text with no match shows no suggestion");
    await act(async () => pageSet("exam-set-by-the-page"));
    await flush();
    assert.equal(container.querySelector("[data-testid=browser-address-suggestions]"), null, "an address the page set is not suggested for");
  } finally {
    await act(async () => root.unmount());
  }
});

test("Settings searches, removes and clears browsing history by time range", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const { platform, calls } = historyPlatform(sample());
  const root = createRoot(container);
  try {
    await act(async () => root.render(
      <PlatformProvider platform={platform}><OrvletIntlProvider><BrowserHistorySettingsGroup /></OrvletIntlProvider></PlatformProvider>,
    ));
    await flush();
    const rows = () => [...container.querySelectorAll("[data-testid=settings-browser-history-list] li")];
    assert.equal(rows().length, 2);
    const search = container.querySelector<HTMLInputElement>("[data-testid=settings-browser-history-search]")!;
    await act(async () => setValue(search, "guide"));
    assert.equal(rows().length, 1);
    assert.match(rows()[0]!.textContent ?? "", /Example guide/u);
    await act(async () => rows()[0]!.querySelector("button")!.click());
    await flush();
    assert.deepEqual(calls, ["remove:https://docs.example.com/guide"]);
    await act(async () => setValue(search, ""));
    assert.equal(rows().length, 1);
    for (const range of ["hour", "day", "week", "month", "all"]) {
      assert.ok(container.querySelector(`[data-testid=settings-browser-history-clear-${range}]`), range);
    }
    await act(async () => container.querySelector<HTMLButtonElement>("[data-testid=settings-browser-history-clear-all]")!.click());
    await flush();
    assert.equal(calls.at(-1), "clear:all");
    assert.equal(rows().length, 0);
  } finally {
    await act(async () => root.unmount());
  }
});
