// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/textGeneratorSettings.ws2e.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { DEFAULT_APPEARANCE_PREFERENCES } from "@orvlet/shared/appearance-preferences";
import type { TextGeneratorsSettings } from "@orvlet/shared/text-generators";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TextGeneratorSettingsSection } from "../src/settings/TextGeneratorSettingsSection.js";
import { UsagePaceAndRetentionBar } from "../src/settings/usage-stats/UsagePaceAndRetentionBar.js";
import { CustomThemeCssControls } from "../src/settings/CustomThemeCssControls.js";
import {
  CUSTOM_THEME_STYLE_ELEMENT_ID,
  applyCustomThemeCss,
  applyThemeBackgroundDataUrl,
} from "../src/lib/customThemeCssRuntime.js";

void testDom;

function mount(element: React.ReactElement) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    rerender: (next: React.ReactElement) =>
      act(() => {
        root.render(next);
      }),
    unmount: () => {
      act(() => {
        root.unmount();
      });
      container.remove();
    },
  };
}

function setInputValue(el: HTMLInputElement | HTMLTextAreaElement, value: string) {
  const proto =
    el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
  const setter = Object.getOwnPropertyDescriptor(proto, "value")?.set;
  setter?.call(el, value);
  el.dispatchEvent(new Event("input", { bubbles: true }));
}

test("TextGeneratorSettingsSection adds generators, runs live Test button, and masks secret refs", async () => {
  let saved: TextGeneratorsSettings = {
    generators: [
      {
        id: "local-ollama",
        name: "Local Ollama",
        kind: "ollama",
        baseUrl: "http://127.0.0.1:11434",
        model: "qwen2.5:3b",
        apiKeyRef: "op://Vault/Ollama/key",
        enabled: true,
      },
    ],
    purposes: { threadTitle: "local-ollama" },
  };
  const testedIds: string[] = [];

  const view = mount(
    <TextGeneratorSettingsSection
      value={saved}
      onChange={(next) => {
        saved = next;
      }}
      onTestGenerator={async (config) => {
        testedIds.push(config.id);
        return { ok: true, latencyMs: 42, reply: "OK" };
      }}
    />,
  );

  try {
    // Secret reference string itself must not be rendered in the list row
    const row = view.container.querySelector('[data-testid="text-generator-row-local-ollama"]');
    assert.ok(row);
    assert.match(row.textContent ?? "", /Secret ref set/u);
    assert.ok(!(row.textContent ?? "").includes("op://Vault/Ollama/key"));

    // Click live Test button
    const testBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="text-generator-test-local-ollama"]',
    );
    assert.ok(testBtn);
    await act(async () => {
      testBtn.click();
    });
    assert.deepEqual(testedIds, ["local-ollama"]);
    const resultEl = view.container.querySelector(
      '[data-testid="text-generator-test-result-local-ollama"]',
    );
    assert.match(resultEl?.textContent ?? "", /OK \(42 ms\): OK/u);

    // Add a second generator via the form
    const nameInput = view.container.querySelector<HTMLInputElement>(
      '[data-testid="text-generator-name"]',
    )!;
    const modelInput = view.container.querySelector<HTMLInputElement>(
      '[data-testid="text-generator-model"]',
    )!;
    const addBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="text-generator-add"]',
    )!;
    act(() => {
      setInputValue(nameInput, "Fast Engine");
      setInputValue(modelInput, "llama3.2:3b");
    });
    act(() => {
      addBtn.click();
    });
    assert.equal(saved.generators.length, 2);
    assert.equal(saved.generators[1]?.id, "fast-engine");
  } finally {
    view.unmount();
  }
});

test("TextGeneratorSettingsSection routes Test through host ITextGeneratorService when connected", async () => {
  const hostCalls: string[] = [];
  const saved: TextGeneratorsSettings = {
    generators: [
      {
        id: "host-engine",
        name: "Host Engine",
        kind: "orvletEngine",
        baseUrl: "http://127.0.0.1:49999/v1",
        model: "local-test-model",
        enabled: true,
      },
    ],
    purposes: {},
  };

  const view = mount(
    <ServiceProvider
      services={
        {
          textGeneratorService: {
            testGenerator: async (config) => {
              hostCalls.push(`${config.id}:${config.baseUrl}`);
              return { ok: true, latencyMs: 11, reply: "OK", model: config.model };
            },
          },
        } as unknown as import("@orvlet/services").IServiceAccessor
      }
    >
      <TextGeneratorSettingsSection value={saved} onChange={() => undefined} />
    </ServiceProvider>,
  );

  try {
    const testBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="text-generator-test-host-engine"]',
    );
    assert.ok(testBtn);
    await act(async () => {
      testBtn.click();
    });
    assert.deepEqual(hostCalls, ["host-engine:http://127.0.0.1:49999/v1"]);
    const resultEl = view.container.querySelector(
      '[data-testid="text-generator-test-result-host-engine"]',
    );
    assert.match(resultEl?.textContent ?? "", /OK \(11 ms\): OK/u);
  } finally {
    view.unmount();
  }
});

test("UsagePaceAndRetentionBar renders burn-rate pace badges and retention selector", () => {
  const nowMs = Date.UTC(2026, 10, 20, 12, 30, 0);
  const resetsAt = new Date(nowMs + 2.5 * 3600 * 1000).toISOString();
  const view = mount(
    <UsagePaceAndRetentionBar
      retention={90}
      onRetentionChange={() => undefined}
      nowMs={nowMs}
      rateLimitWindows={[
        {
          id: "ok-win",
          providerLabel: "Anthropic",
          window: {
            name: "tokens",
            remainingFraction: 0.65,
            policyWindowSeconds: 5 * 3600,
            resetAt: resetsAt,
          },
        },
        {
          id: "hot-win",
          providerLabel: "OpenAI",
          window: {
            name: "requests",
            limit: 100,
            remaining: 15,
            policyWindowSeconds: 5 * 3600,
            resetAt: resetsAt,
          },
        },
      ]}
    />,
  );

  try {
    const okBadge = view.container.querySelector('[data-testid="usage-pace-badge-ok-win"]');
    const hotBadge = view.container.querySelector('[data-testid="usage-pace-badge-hot-win"]');
    assert.equal(okBadge?.getAttribute("data-pace-status"), "on-pace");
    assert.equal(hotBadge?.getAttribute("data-pace-status"), "over-pace");
    assert.match(hotBadge?.textContent ?? "", /Over pace/u);
    assert.match(hotBadge?.textContent ?? "", /Exhausts in ~/u);
    assert.ok(view.container.querySelector('[data-testid="usage-retention-select"]'));
  } finally {
    view.unmount();
  }
});

test("CustomThemeCssControls blocks remote CSS and customThemeCssRuntime injects only validated local CSS", () => {
  let savedCss: string | undefined;
  const view = mount(
    <CustomThemeCssControls
      preferences={DEFAULT_APPEARANCE_PREFERENCES}
      onSave={(patch) => {
        savedCss = patch.customThemeCss;
      }}
    />,
  );

  try {
    const textarea = view.container.querySelector<HTMLTextAreaElement>(
      '[data-testid="settings-custom-theme-css-input"]',
    )!;
    const applyBtn = view.container.querySelector<HTMLButtonElement>(
      '[data-testid="settings-custom-theme-css-apply"]',
    )!;

    // Remote URL rejected inline and Apply disabled
    act(() => {
      setInputValue(textarea, `body { background: url("https://evil.example/x.png"); }`);
    });
    assert.equal(applyBtn.disabled, true);
    assert.match(
      view.container.querySelector('[data-testid="settings-custom-theme-css-error"]')?.textContent ?? "",
      /blocks remote or unsafe URLs/u,
    );

    // Valid local CSS enables Apply and saves
    act(() => {
      setInputValue(textarea, `:root { --radius: 0.75rem; }`);
    });
    assert.equal(applyBtn.disabled, false);
    act(() => {
      applyBtn.click();
    });
    assert.equal(savedCss, `:root { --radius: 0.75rem; }`);

    // Runtime helper injects valid CSS and refuses invalid CSS
    const ok = applyCustomThemeCss(`:root { --radius: 0.75rem; }`, document);
    assert.equal(ok.ok, true);
    assert.equal(document.getElementById(CUSTOM_THEME_STYLE_ELEMENT_ID)?.textContent, `:root { --radius: 0.75rem; }`);
    const bad = applyCustomThemeCss(`@import url("https://evil.example/a.css");`, document);
    assert.equal(bad.ok, false);
    assert.equal(document.getElementById(CUSTOM_THEME_STYLE_ELEMENT_ID), null);

    // Background data URL guard rejects SVG and remote URLs
    assert.equal(applyThemeBackgroundDataUrl("https://evil.example/bg.png", document.documentElement), false);
    assert.equal(applyThemeBackgroundDataUrl("data:image/svg+xml;base64,PHN2Zz4=", document.documentElement), false);
    assert.equal(
      applyThemeBackgroundDataUrl(
        "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
        document.documentElement,
      ),
      true,
    );
    applyThemeBackgroundDataUrl(undefined, document.documentElement);
  } finally {
    view.unmount();
  }
});
