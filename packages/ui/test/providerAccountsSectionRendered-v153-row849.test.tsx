import { TestProviders } from "./providerTestHarness.js";
import assert from "node:assert/strict";
import { JSDOM } from "jsdom";
import React, { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import test from "node:test";
import {
  ProviderAccountsSection,
  withProviderAccountsPatch,
  type ProviderAccountsPatch,
} from "../src/settings/model-provider-section/ProviderAccountsSection.js";

const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", { url: "http://localhost" });
Object.defineProperty(globalThis, "window", { configurable: true, value: dom.window });
Object.defineProperty(globalThis, "document", { configurable: true, value: dom.window.document });
Object.defineProperty(globalThis, "navigator", { configurable: true, value: dom.window.navigator });
Object.defineProperty(globalThis, "HTMLElement", { configurable: true, value: dom.window.HTMLElement });
Object.defineProperty(globalThis, "IS_REACT_ACT_ENVIRONMENT", { configurable: true, value: true });

const personalId = "a-000000000001";
const workId = "a-000000000002";
type FormProvider = Parameters<typeof ProviderAccountsSection>[0]["provider"];

const initialProvider = {
  providerId: "provider-fixture",
  config: {
    access: {
      type: "api-key",
      hasApiKey: true,
      accounts: {
        activeId: personalId,
        entries: [
          { id: personalId, name: "Personal", hasApiKey: true, hint: "…1a2b", headerNames: [] },
          { id: workId, name: "Work", hasApiKey: true, hint: "…3c4d", headerNames: ["OpenAI-Organization"] },
        ],
      },
    },
    api: { headerNames: [] },
  },
  personalConfig: {
    access: { type: "api-key" },
    api: {},
  },
} as unknown as FormProvider;

test("rendered provider Accounts group switches the active account through its save callback", async () => {
  const rootElement = dom.window.document.getElementById("root");
  assert.ok(rootElement);
  const root: Root = createRoot(rootElement);
  const patches: ProviderAccountsPatch[] = [];

  function Harness() {
    const [provider, setProvider] = useState(initialProvider);
    return (
      <ProviderAccountsSection
        provider={provider}
        providerName="Example Provider"
        onSaveAccountsPatch={async (patch) => {
          patches.push(patch);
          setProvider((current) => withProviderAccountsPatch(current, patch));
        }}
      />
    );
  }

  try {
    await act(async () => root.render(<TestProviders><Harness /></TestProviders>));
    const section = rootElement.querySelector('[data-testid="model-provider-accounts"]');
    assert.ok(section);
    assert.match(section.textContent ?? "", /Each account has its own API key and headers/u);
    assert.match(section.textContent ?? "", /Personal/u);
    assert.match(section.textContent ?? "", /Work/u);
    assert.match(section.textContent ?? "", /Active/u);

    const useWork = section.querySelector<HTMLButtonElement>(`[data-testid="model-provider-account-use-${workId}"]`);
    assert.ok(useWork, "inactive account has a visible Use action");
    await act(async () => {
      useWork.dispatchEvent(new dom.window.MouseEvent("click", { bubbles: true }));
    });

    assert.equal(patches.length, 1);
    assert.equal(patches[0]!.access.accounts.activeId, workId);
    assert.deepEqual(patches[0]!.access.accounts.entries.map((entry) => entry.id), [personalId, workId]);
    assert.equal(patches[0]!.access.apiKey, undefined, "switching sends no credential value");

    const activeWork = rootElement.querySelector(`[data-testid="model-provider-account-${workId}"]`);
    assert.match(activeWork?.textContent ?? "", /Active/u);
    assert.equal(rootElement.querySelector(`[data-testid="model-provider-account-use-${workId}"]`), null);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
  }
});
