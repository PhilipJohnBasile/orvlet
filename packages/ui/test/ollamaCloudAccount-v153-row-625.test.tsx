import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { JSDOM } from "jsdom";
import type { ProviderSettingsFormProvider } from "../src/lib/providerSettingsFormTypes.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import {
  isOllamaCloudAccountPanelTarget,
  isTrustedOllamaCloudSignInUrl,
  OllamaCloudAccountSection,
} from "../src/settings/model-provider-section/OllamaCloudAccountSection-v153-row-625.js";

type AccountStatus =
  | { readonly state: "signed-in"; readonly name: string; readonly plan?: string }
  | { readonly state: "signed-out" };

function ollamaProvider(options: { templateId?: string; baseUrl?: string } = {}): ProviderSettingsFormProvider {
  return {
    templateId: options.templateId ?? "ollama",
    providerId: "ollama-local",
    enabled: true,
    executable: true,
    hasPersonalConfig: false,
    personalConfig: {},
    config: { api: { baseUrl: options.baseUrl ?? "http://127.0.0.1:11434/v1" } },
    models: [],
  };
}

test("Ollama account controls are scoped to a local/private Ollama provider", () => {
  assert.equal(isOllamaCloudAccountPanelTarget(ollamaProvider()), true);
  assert.equal(isOllamaCloudAccountPanelTarget(ollamaProvider({ baseUrl: "http://192.168.1.8:11434/v1" })), true);
  assert.equal(isOllamaCloudAccountPanelTarget(ollamaProvider({ baseUrl: "https://ollama.com/api" })), false);
  assert.equal(isOllamaCloudAccountPanelTarget(ollamaProvider({ templateId: "openai" })), false);
  assert.equal(isOllamaCloudAccountPanelTarget(null), false);
  assert.equal(isOllamaCloudAccountPanelTarget({ templateId: "ollama", config: { api: { baseUrl: 11434 } } }), false);
  assert.equal(isOllamaCloudAccountPanelTarget({ templateId: "ollama", api: { baseUrl: "http://127.0.0.1:11434" } }), false);
});

test("renderer independently validates the external Ollama sign-in destination", () => {
  assert.equal(isTrustedOllamaCloudSignInUrl("https://ollama.com/connect?state=temporary"), true);
  assert.equal(isTrustedOllamaCloudSignInUrl("http://ollama.com/connect"), false);
  assert.equal(isTrustedOllamaCloudSignInUrl("https://ollama.com.attacker.example/connect"), false);
  assert.equal(isTrustedOllamaCloudSignInUrl("https://attacker.example/connect"), false);
});

test("account card makes no request on mount, opens only a trusted sign-in link, and refreshes the actual account", async () => {
  const dom = new JSDOM("<!doctype html><html><body><div id='root'></div></body></html>", {
    url: "http://localhost",
    pretendToBeVisual: true,
  });
  const globals = {
    window: dom.window,
    document: dom.window.document,
    navigator: dom.window.navigator,
    HTMLElement: dom.window.HTMLElement,
    MouseEvent: dom.window.MouseEvent,
    IS_REACT_ACT_ENVIRONMENT: true,
  };
  const previous = new Map(Object.keys(globals).map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]));
  for (const [name, value] of Object.entries(globals)) {
    Object.defineProperty(globalThis, name, {
      configurable: true,
      writable: true,
      value,
    });
  }

  let status: AccountStatus = { state: "signed-out" };
  let statusReads = 0;
  let signInReads = 0;
  let signouts = 0;
  let signInUrl = "https://ollama.com/connect?state=temporary";
  const opened: string[] = [];
  const service = {
    getOllamaCloudAccountStatus: async () => {
      statusReads += 1;
      return status;
    },
    getOllamaCloudSignInUrl: async () => {
      signInReads += 1;
      return signInUrl;
    },
    signOutOllamaCloudAccount: async () => {
      signouts += 1;
    },
  };
  const platform = { openExternal: (url: string) => opened.push(url) };
  const root = createRoot(dom.window.document.getElementById("root")!);
  const button = (testId: string) => {
    const element = dom.window.document.querySelector<HTMLButtonElement>(`[data-testid="${testId}"]`);
    assert.ok(element, `missing ${testId}`);
    return element;
  };
  const click = async (testId: string) => {
    await act(async () => {
      button(testId).click();
      await new Promise((resolve) => setTimeout(resolve, 0));
    });
  };

  try {
    await act(async () =>
      root.render(
        <ServiceProvider services={{ providerSettingsService: service } as never}>
          <PlatformProvider platform={platform as never}>
            <OllamaCloudAccountSection provider={ollamaProvider()} />
          </PlatformProvider>
        </ServiceProvider>,
      ),
    );
    assert.equal(statusReads, 0, "rendering provider settings must not contact the Ollama server");
    assert.equal(signInReads, 0);

    await click("ollama-cloud-account-check");
    assert.equal(statusReads, 1);
    assert.match(dom.window.document.querySelector('[data-testid="ollama-cloud-account"]')?.textContent ?? "", /signed out/u);

    await click("ollama-cloud-account-signin");
    assert.equal(signInReads, 1);
    assert.deepEqual(opened, ["https://ollama.com/connect?state=temporary"]);
    assert.match(dom.window.document.querySelector('[data-testid="ollama-cloud-account"]')?.textContent ?? "", /check the account status when finished/u);

    status = { state: "signed-in", name: "Ada", plan: "Pro" };
    await click("ollama-cloud-account-check");
    assert.match(dom.window.document.querySelector('[data-testid="ollama-cloud-account"]')?.textContent ?? "", /Ada.*Pro plan/u);
    assert.ok(button("ollama-cloud-account-signout"));

    await click("ollama-cloud-account-signout");
    assert.equal(signouts, 1);
    assert.equal(button("ollama-cloud-account-signin").disabled, false);
    assert.match(dom.window.document.querySelector('[data-testid="ollama-cloud-account"]')?.textContent ?? "", /signed out/u);

    signInUrl = "https://attacker.example/phishing";
    await click("ollama-cloud-account-signin");
    assert.equal(signInReads, 2);
    assert.deepEqual(opened, ["https://ollama.com/connect?state=temporary"]);
    assert.match(dom.window.document.querySelector('[data-testid="ollama-cloud-account"]')?.textContent ?? "", /outside the official Ollama website/u);
  } finally {
    await act(async () => root.unmount());
    dom.window.close();
    for (const name of Object.keys(globals)) {
      const descriptor = previous.get(name);
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else Reflect.deleteProperty(globalThis, name);
    }
  }
});

test("the sign-in destination helper rejects a non-Ollama URL", async () => {
  assert.equal(isTrustedOllamaCloudSignInUrl("https://attacker.example/phishing"), false);
});
