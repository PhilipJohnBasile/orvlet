// Row 1376 rendered: the masked prompt offers saved accounts (names only) and requires the explicit
// per-site allow before the first use (specs/browser-credential-fill-v153-row1376.md, "Saved passwords").
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type {
  BrowserCredentialFillFromSavedRequest,
  BrowserCredentialFillPromptPayload,
  BrowserSavedAccounts,
  IPlatformService,
} from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { BrowserCredentialFillBar } from "../src/browser-use/BrowserCredentialFillBar.js";

const container = () => testDom.window.document.getElementById("root")!;
const q = (selector: string) => container().querySelector<HTMLElement>(selector);

function setup(accounts: BrowserSavedAccounts) {
  let emit: ((payload: BrowserCredentialFillPromptPayload) => void) | undefined;
  const fills: BrowserCredentialFillFromSavedRequest[] = [];
  const platform = {
    onBrowserCredentialFillPrompt: (handler: (payload: BrowserCredentialFillPromptPayload) => void) => {
      emit = handler;
      return () => undefined;
    },
    onBrowserCredentialGuard: () => () => undefined,
    submitBrowserCredentialFill: async () => ({ filled: false }),
    getBrowserCredentialSavedAccounts: async () => accounts,
    fillBrowserCredentialFromSaved: async (request: BrowserCredentialFillFromSavedRequest) => {
      fills.push(request);
      return { filled: true };
    },
  } as unknown as IPlatformService;
  return { platform, fills, prompt: () => emit?.({ requestId: "req-1", tabId: "tab-1", origin: "https://bank.example", fieldLabel: "Password", expiresAt: Date.now() + 30_000 }) };
}

async function render(platform: IPlatformService) {
  const root = createRoot(container());
  await act(async () => root.render(<PlatformProvider platform={platform}><BrowserCredentialFillBar tabId="tab-1" /></PlatformProvider>));
  return root;
}

test("a not-yet-allowed saved account needs the explicit allow, which is sent with the fill", async () => {
  const { platform, fills, prompt } = setup({ available: true, source: { kind: "test-store", label: "Test store" }, accounts: [{ account: "tess", allowed: false }] });
  const root = await render(platform);
  try {
    await act(async () => prompt());
    const use = q('[data-testid="browser-credential-saved-use"]') as HTMLButtonElement;
    assert.ok(use, "the saved account is offered");
    assert.equal(use.textContent, "Use saved password for tess");
    assert.equal(use.disabled, true, "disabled until the user allows the site");
    assert.equal(container().textContent?.includes("Allow Orvlet to use this saved password on https://bank.example"), true);
    await act(async () => (q('[data-testid="browser-credential-saved-allow"]') as HTMLInputElement).click());
    assert.equal((q('[data-testid="browser-credential-saved-use"]') as HTMLButtonElement).disabled, false);
    await act(async () => q('[data-testid="browser-credential-saved-use"]')!.click());
    assert.deepEqual(fills, [{ requestId: "req-1", account: "tess", allowSite: true }]);
    assert.equal(q('[data-testid="browser-credential-fill-prompt"]'), null, "the prompt closes after the fill");
  } finally {
    await act(async () => root.unmount());
  }
});

test("an allowed account fills with one click; no source shows only the paste path", async () => {
  const allowed = setup({ available: true, accounts: [{ account: "tess", allowed: true }] });
  let root = await render(allowed.platform);
  try {
    await act(async () => allowed.prompt());
    assert.equal(q('[data-testid="browser-credential-saved-allow"]'), null);
    await act(async () => q('[data-testid="browser-credential-saved-use"]')!.click());
    assert.deepEqual(allowed.fills, [{ requestId: "req-1", account: "tess", allowSite: true }]);
  } finally {
    await act(async () => root.unmount());
  }
  const none = setup({ available: false, accounts: [] });
  root = await render(none.platform);
  try {
    await act(async () => none.prompt());
    assert.ok(q('[data-testid="browser-credential-fill-input"]'), "the masked paste input remains");
    assert.equal(q('[data-testid="browser-credential-saved"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
