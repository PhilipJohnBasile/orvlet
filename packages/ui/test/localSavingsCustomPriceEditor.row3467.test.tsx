// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row 3467: custom numeric USD/1M price editor in Local Cloud Savings Meter with offline persistence.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { resolve } from "node:path";
import test, { after } from "node:test";
import React, { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import {
  CUSTOM_CLOUD_RATE_CARD_ID,
  DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
  buildCustomCloudRateCard,
  parseCustomUsdPer1M,
  resolveEffectiveCloudRateCard,
  type LocalTokenUsageSample,
} from "@orvlet/shared/workbench/zero-egress-and-savings";
import {
  WorkbenchCouncilDrawer,
  clearPersistedCloudSavingsPricing,
  readPersistedCloudSavingsPricing,
  useWorkbenchCouncilController,
} from "../src/workbench-council/index.js";

after(() => testDom.window.close());

function setInputValue(input: HTMLInputElement, value: string): void {
  const setter = Object.getOwnPropertyDescriptor(
    testDom.window.HTMLInputElement.prototype,
    "value",
  )?.set;
  setter?.call(input, value);
  input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
}

async function withMounted(
  element: React.ReactElement,
  run: (ctx: {
    container: HTMLDivElement;
    byTestId: <T extends HTMLElement = HTMLElement>(id: string) => T;
    queryTestId: <T extends HTMLElement = HTMLElement>(id: string) => T | null;
  }) => Promise<void> | void,
) {
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root: Root = createRoot(container);
  const queryTestId = <T extends HTMLElement = HTMLElement>(id: string): T | null =>
    container.querySelector<T>(`[data-testid="${id}"]`);
  const byTestId = <T extends HTMLElement = HTMLElement>(id: string): T => {
    const el = queryTestId<T>(id);
    assert.ok(el, `missing data-testid="${id}"`);
    return el;
  };
  try {
    await act(async () => {
      root.render(element);
    });
    await run({ container, byTestId, queryTestId });
  } finally {
    await act(async () => {
      root.unmount();
    });
    container.remove();
  }
}

test("row 3467: parseCustomUsdPer1M, buildCustomCloudRateCard, and resolveEffectiveCloudRateCard validate finite non-negative rates", () => {
  assert.deepEqual(parseCustomUsdPer1M("0"), { ok: true, value: 0 });
  assert.deepEqual(parseCustomUsdPer1M("4.25"), { ok: true, value: 4.25 });
  assert.deepEqual(parseCustomUsdPer1M("  12.5 "), { ok: true, value: 12.5 });
  assert.equal(parseCustomUsdPer1M("").ok, false);
  assert.equal(parseCustomUsdPer1M("-3").ok, false);
  assert.equal(parseCustomUsdPer1M("abc").ok, false);
  assert.equal(parseCustomUsdPer1M("Infinity").ok, false);
  assert.equal(parseCustomUsdPer1M("999999").ok, false);

  const customCard = buildCustomCloudRateCard({ inputUsdPer1M: 10, outputUsdPer1M: 40 });
  assert.equal(customCard.id, CUSTOM_CLOUD_RATE_CARD_ID);
  assert.equal(customCard.inputUsdPer1M, 10);
  assert.equal(customCard.cachedInputUsdPer1M, 1);
  assert.equal(customCard.outputUsdPer1M, 40);

  const resolved = resolveEffectiveCloudRateCard(
    DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
    CUSTOM_CLOUD_RATE_CARD_ID,
    { inputUsdPer1M: 10, outputUsdPer1M: 40 },
  );
  assert.equal(resolved.id, CUSTOM_CLOUD_RATE_CARD_ID);
  assert.equal(resolved.inputUsdPer1M, 10);
  assert.equal(resolved.outputUsdPer1M, 40);
});

test("row 3467: inline custom USD/1M editor recalculates totals immediately, validates errors, persists across offline reload, and isolates workspaces", async () => {
  clearPersistedCloudSavingsPricing();

  // Session s1: 1M uncached input, 0 cached, 500k output.
  // Historical s2: 1M uncached input, 0 cached, 500k output.
  // Cumulative: 2M uncached input, 1M output.
  const samples: LocalTokenUsageSample[] = [
    { sessionId: "s1", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 500_000 },
    { sessionId: "s2", uncachedInputTokens: 1_000_000, cachedInputTokens: 0, outputTokens: 500_000 },
  ];

  function SavingsDrawerHarness(props: {
    readonly workspacePath: string;
    readonly workspaceIdentity?: string;
  }) {
    const controller = useWorkbenchCouncilController({
      workspace: {
        workspacePath: props.workspacePath,
        ...(props.workspaceIdentity ? { workspaceIdentity: props.workspaceIdentity } : {}),
      },
      initialTab: "egress-savings",
      tokenSamples: samples,
      activeSessionId: "s1",
      rateCards: DEFAULT_CLOUD_REFERENCE_RATE_CARDS,
    });
    return <WorkbenchCouncilDrawer controller={controller} />;
  }

  // 1. First mount: default flagship ($15 in, $75 out) -> Session $52.50, Cumulative $105.00.
  await withMounted(<SavingsDrawerHarness workspacePath="/repo/offline-savings" />, async ({ container, byTestId, queryTestId }) => {
    assert.equal(container.querySelectorAll("select").length, 0);
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$52.50");
    assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$105.00");

    const inputField = byTestId<HTMLInputElement>("cloud-savings-custom-input-usd");
    const outputField = byTestId<HTMLInputElement>("cloud-savings-custom-output-usd");
    assert.equal(inputField.value, "15");
    assert.equal(outputField.value, "75");

    // Edit custom input ($10/1M) and output ($40/1M):
    // Session = 1M*$10 + 0.5M*$40 = $30.00; Cumulative = 2M*$10 + 1M*$40 = $60.00.
    await act(async () => {
      setInputValue(inputField, "10");
    });
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$47.50");
    assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$95.00");

    await act(async () => {
      setInputValue(outputField, "40");
    });
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$30.00");
    assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$60.00");
    assert.equal(byTestId("cloud-savings-rate-card-label").textContent, "Custom rate (user estimate)");
    assert.ok(byTestId("cloud-savings-custom-reset"));

    // Invalid input shows alert and keeps last valid totals & persisted rates untouched.
    await act(async () => {
      setInputValue(inputField, "-5");
    });
    assert.equal(inputField.getAttribute("aria-invalid"), "true");
    assert.equal(byTestId("cloud-savings-custom-price-error").getAttribute("role"), "alert");
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$30.00");
    assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$60.00");

    // Verify persisted offline payload retained the valid custom rates (not "-5").
    const stored = readPersistedCloudSavingsPricing("/repo/offline-savings");
    assert.deepEqual(stored, {
      selectedRateCardId: CUSTOM_CLOUD_RATE_CARD_ID,
      customRateOverride: { inputUsdPer1M: 10, outputUsdPer1M: 40 },
    });
    assert.equal(queryTestId("cloud-savings-custom-price-error") !== null, true);
  });

  // 2. Simulated offline reload (fresh mount for same workspace) restores custom rates & totals immediately.
  await withMounted(<SavingsDrawerHarness workspacePath="/repo/offline-savings" />, async ({ byTestId, queryTestId }) => {
    assert.equal(byTestId<HTMLInputElement>("cloud-savings-custom-input-usd").value, "10");
    assert.equal(byTestId<HTMLInputElement>("cloud-savings-custom-output-usd").value, "40");
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$30.00");
    assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$60.00");

    // Reset preset restores flagship ($15/$75) and clears custom override from storage.
    await act(async () => {
      byTestId<HTMLButtonElement>("cloud-savings-custom-reset").click();
    });
    assert.equal(byTestId("cloud-savings-session-usd").textContent, "$52.50");
    assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$105.00");
    assert.equal(queryTestId("cloud-savings-custom-reset"), null);
    assert.equal(readPersistedCloudSavingsPricing("/repo/offline-savings")?.customRateOverride, null);
  });

  // 3. Remote workspace with identical filesystem path remains strictly isolated.
  await withMounted(
    <SavingsDrawerHarness
      workspacePath="/repo/offline-savings"
      workspaceIdentity="remote:ssh:studio:/repo/offline-savings"
    />,
    async ({ byTestId }) => {
      await act(async () => {
        setInputValue(byTestId<HTMLInputElement>("cloud-savings-custom-input-usd"), "2");
        setInputValue(byTestId<HTMLInputElement>("cloud-savings-custom-output-usd"), "8");
      });
      assert.equal(byTestId("cloud-savings-cumulative-usd").textContent, "$12.00");
      assert.equal(readPersistedCloudSavingsPricing("/repo/offline-savings")?.customRateOverride, null);
      assert.deepEqual(
        readPersistedCloudSavingsPricing("remote:ssh:studio:/repo/offline-savings")?.customRateOverride,
        { inputUsdPer1M: 2, outputUsdPer1M: 8 },
      );
    },
  );

  clearPersistedCloudSavingsPricing();
});

test("row 3467: ZeroEgressAndSavingsHeader follows DESIGN.md tokens with zero raw selects or inline font-size", async () => {
  const source = await readFile(
    resolve(import.meta.dirname, "../src/workbench-council/ZeroEgressAndSavingsHeader.tsx"),
    "utf8",
  );
  const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/[^\n]*/gu, "");
  assert.equal(/<select\b/iu.test(code), false);
  assert.equal(/\btext-(?:xs|sm|base|lg|xl)\b/u.test(code), false);
  assert.equal(/fontSize/u.test(code), false);
  assert.equal(/#[0-9a-fA-F]{3,8}\b/u.test(code), false);
});
