// Settings → Privacy & network: the SOCKS5, PAC, system-proxy and WPAD controls of ledger row 1909
// (specs/network-proxy.md, "System proxy, PAC, WPAD and SOCKS5"). Values the transport would reject
// are refused with a reason before they are saved.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/proxyFields.row1909.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { InlineSavedTextRow } from "../src/settings/InlineSavedTextRow.js";
import { validatePacUrlSetting, validateSocks5Setting } from "../src/settings/proxyFieldValidation.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

test("a SOCKS5 address is accepted bare or with a scheme, and blank turns it off", () => {
  for (const ok of ["", "127.0.0.1:1080", "socks5://127.0.0.1:1080", "socks5h://user:pa%20ss@proxy.local:1080", "socks5://[::1]:1080"]) {
    assert.equal(validateSocks5Setting(ok), null, ok);
  }
  assert.match(validateSocks5Setting("http://127.0.0.1:1080") ?? "", /must start with socks5:\/\//);
  assert.match(validateSocks5Setting("socks5://") ?? "", /SOCKS5 proxy/);
});

test("a PAC address must be an http or https URL", () => {
  assert.equal(validatePacUrlSetting(""), null);
  assert.equal(validatePacUrlSetting("http://proxy.example.com/proxy.pac"), null);
  assert.equal(validatePacUrlSetting("https://wpad.corp.test/wpad.dat"), null);
  assert.match(validatePacUrlSetting("file:///etc/proxy.pac") ?? "", /http:\/\/ or https:\/\//);
  assert.match(validatePacUrlSetting("proxy.pac") ?? "", /PAC script address/);
});

test("the text row saves a valid address and refuses an invalid one with its reason", async () => {
  const saved: string[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <InlineSavedTextRow label="SOCKS5 proxy" description="" value="" validate={validateSocks5Setting} onSave={async (value) => void saved.push(value)} />
      </OrvletIntlProvider>,
    ),
  );
  try {
    const input = container.querySelector("input")!;
    const type = async (text: string) =>
      act(async () => {
        const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
        setter.call(input, text);
        input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
      });
    await type("http://nope:1");
    const button = container.querySelector("button")!;
    assert.equal(button.disabled, true, "Save is off for an invalid value");
    assert.match(container.querySelector("[role=alert]")?.textContent ?? "", /must start with socks5:\/\//);
    await type("socks5://127.0.0.1:1080");
    assert.equal(container.querySelector("[role=alert]"), null);
    assert.equal(button.disabled, false);
    await act(async () => button.click());
    assert.deepEqual(saved, ["socks5://127.0.0.1:1080"]);
  } finally {
    await act(async () => root.unmount());
  }
});
