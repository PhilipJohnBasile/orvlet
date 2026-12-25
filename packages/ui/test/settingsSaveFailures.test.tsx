// Settings saves that fail are reported once and never look saved (specs/settings-structure.md, "Saving settings").
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/settingsSaveFailures.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import enUS from "../src/i18n/locales/en-US.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { InlineSavedTextRow } from "../src/settings/InlineSavedTextRow.js";
import { SavedTextSettingRow } from "../src/settings/SettingsFormRows.js";
import {
  SettingsSaveError,
  describeSettingsSaveError,
  isUnreadableSettingsFileError,
} from "../src/settings/settingsTextDraft.js";
import { runSettingsSave } from "../src/settings/settingsSave.js";

const formatMessage = ({ id }: { id: string }, values?: Record<string, string | number>) => {
  let message = (enUS as Record<string, string>)[id] ?? id;
  for (const [key, value] of Object.entries(values ?? {})) message = message.replaceAll(`{${key}}`, String(value));
  return message;
};

test("a rejected switch save shows one error toast with the service message and keeps the old value", async () => {
  const toasts: string[] = [];
  const logs: unknown[][] = [];
  let checked = false;
  // The same shape every Settings page switch handler uses.
  const handleChange = async (next: boolean) => {
    const saved = await runSettingsSave({
      operation: async () => {
        throw new Error("Error: disk full");
      },
      formatMessage,
      notify: (message) => toasts.push(message),
      log: (...args) => logs.push(args),
    });
    if (!saved.ok) return;
    checked = next;
  };
  await handleChange(true);
  assert.deepEqual(toasts, ["Settings were not saved: disk full"]);
  assert.equal(checked, false, "the control keeps its previous value");
  assert.equal(logs.length, 1, "the failure is logged once");
  assert.ok(!JSON.stringify(logs).includes("true"), "the attempted value is not logged");
});

test("a successful save resolves with its value and reports nothing", async () => {
  const toasts: string[] = [];
  const result = await runSettingsSave({ operation: async () => 7, formatMessage, notify: (m) => toasts.push(m), log: () => {} });
  assert.deepEqual(result, { ok: true, value: 7 });
  assert.deepEqual(toasts, []);
});

test("a field save rejects with the described reason and shows no toast; toastAndField does both", async () => {
  const toasts: string[] = [];
  await assert.rejects(
    runSettingsSave({
      operation: () => Promise.reject(new Error("read-only volume")),
      formatMessage,
      surface: "field",
      notify: (m) => toasts.push(m),
      log: () => {},
    }),
    (error: unknown) => error instanceof SettingsSaveError && error.message === "Settings were not saved: read-only volume",
  );
  assert.deepEqual(toasts, []);
  await assert.rejects(
    runSettingsSave({
      operation: () => Promise.reject(new Error("copy failed")),
      formatMessage,
      surface: "toastAndField",
      notify: (m) => toasts.push(m),
      log: () => {},
    }),
    SettingsSaveError,
  );
  assert.deepEqual(toasts, ["Settings were not saved: copy failed"]);
});

test("an unreadable settings file is named as such, even after the class is lost over RPC", () => {
  const rpcError = Object.assign(new Error("Settings were not saved because /x/setting.json could not be read. Fix or remove the file to save settings again."), {
    code: "SETTINGS_FILE_UNREADABLE",
  });
  assert.equal(isUnreadableSettingsFileError(rpcError), true);
  assert.equal(isUnreadableSettingsFileError(new Error("other")), false);
  const text = describeSettingsSaveError(rpcError, formatMessage);
  assert.match(text, /^Settings could not be saved because the settings file could not be read\./);
  assert.match(text, /Fix or remove the file/);
  assert.equal(describeSettingsSaveError(new Error(""), formatMessage), "Settings were not saved. Try again.");
});

function typeInto(input: HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
  setter.call(input, text);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

for (const [name, Row] of [
  ["InlineSavedTextRow", InlineSavedTextRow],
  ["SavedTextSettingRow", SavedTextSettingRow],
] as const) {
  test(`${name}: a failed blur save shows the reason under the field and keeps the draft`, async () => {
    const container = testDom.window.document.getElementById("root")!;
    const root = createRoot(container);
    let fail = true;
    const saves: string[] = [];
    const onSave = async (value: string) => {
      saves.push(value);
      if (fail) throw new Error("disk full");
    };
    await act(async () =>
      root.render(
        <OrvletIntlProvider>
          <Row label="Field" description="d" value="alpha" onSave={onSave} />
        </OrvletIntlProvider>,
      ),
    );
    try {
      const input = container.querySelector("input")!;
      await act(async () => typeInto(input, "beta"));
      await act(async () => {
        input.dispatchEvent(new testDom.window.FocusEvent("focusout", { bubbles: true }));
      });
      assert.deepEqual(saves, ["beta"]);
      assert.equal(container.querySelector("[role=alert]")?.textContent, "Settings were not saved: disk full");
      assert.equal(input.value, "beta", "the typed draft is kept");

      // Typing clears the reason; a retry that succeeds leaves no error.
      await act(async () => typeInto(input, "gamma"));
      assert.equal(container.querySelector("[role=alert]"), null);
      fail = false;
      await act(async () => {
        input.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
      });
      assert.deepEqual(saves, ["beta", "gamma"]);
      assert.equal(container.querySelector("[role=alert]"), null);
    } finally {
      await act(async () => root.unmount());
    }
  });
}
