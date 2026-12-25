// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/localInferenceDiscoveryCard.row1226.test.tsx
// specs/ollama-endpoint-pools.md "Discovery and enrollment": no browse on mount, one explicit Search,
// explicit Add per candidate, already-added candidates offered once, visible failure states.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPlatformService } from "@orvlet/shared";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { LocalInferenceDiscoveryCard } from "../src/settings/model-provider-section/LocalInferenceDiscoveryCard.js";

const RESULT = {
  candidates: [
    { id: "_ollama._tcp/Studio Ollama", displayName: "Studio Ollama", serviceType: "_ollama._tcp" as const, kind: "ollama" as const, host: "studio.local", port: 11_434, scheme: "http" as const, baseUrl: "http://studio.local:11434/v1", requiresKey: false },
    { id: "_orvlet._tcp/Orvlet on Studio", displayName: "Orvlet on Studio", serviceType: "_orvlet._tcp" as const, kind: "orvlet-engine" as const, host: "studio.local", port: 47_832, scheme: "https" as const, baseUrl: "https://studio.local:47832/v1", requiresKey: true, version: "1.2.3" },
  ],
  source: "available" as const,
  truncated: false,
  unresolved: 1,
  durationMs: 12,
};

async function flush() {
  for (let index = 0; index < 4; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 5)));
}

test("discovery browses only on Search and adds only the candidate the user picks", async () => {
  let browses = 0;
  const platform = { async discoverLocalInferenceEndpoints() { browses += 1; return structuredClone(RESULT); } } as unknown as IPlatformService;
  const added: string[] = [];
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <LocalInferenceDiscoveryCard addedBaseUrls={["http://studio.local:11434/v1/"]} onAdd={async (candidate) => { added.push(candidate.id); }} />
        </PlatformProvider>,
      ),
    );
    await flush();
    assert.equal(browses, 0, "mounting never browses");
    assert.equal(container.querySelectorAll('[data-testid="local-inference-discovery-candidate"]').length, 0);
    const search = container.querySelector<HTMLButtonElement>('[data-testid="local-inference-discovery-search"]')!;
    await act(async () => search.click());
    await flush();
    assert.equal(browses, 1);
    const rows = [...container.querySelectorAll<HTMLElement>('[data-testid="local-inference-discovery-candidate"]')];
    assert.deepEqual(rows.map((row) => row.dataset.candidateId), RESULT.candidates.map((candidate) => candidate.id));
    assert.match(rows[0]!.textContent ?? "", /not verified/u);
    assert.match(rows[1]!.textContent ?? "", /needs the owner's LAN key/u);
    assert.match(container.querySelector('[data-testid="local-inference-discovery-note"]')?.textContent ?? "", /1 announcement could not be resolved/u);
    const buttons = [...container.querySelectorAll<HTMLButtonElement>('[data-testid="local-inference-discovery-add"]')];
    // The Ollama endpoint already exists as a provider (trailing slash ignored): not offered twice.
    assert.equal(buttons[0]!.disabled, true);
    assert.equal(buttons[0]!.textContent, "Already added");
    assert.equal(buttons[1]!.disabled, false);
    await act(async () => buttons[1]!.click());
    await flush();
    assert.deepEqual(added, ["_orvlet._tcp/Orvlet on Studio"]);
    assert.equal(browses, 1, "adding does not browse again");
  } finally {
    await act(async () => root.unmount());
  }
});

test("an unavailable browse, an empty browse and a failed Add are visible and save nothing", async () => {
  const results = [
    { candidates: [], source: "unavailable" as const, truncated: false, unresolved: 0, durationMs: 0, error: "Bonjour discovery is not available on this Mac." },
    { candidates: [], source: "available" as const, truncated: false, unresolved: 0, durationMs: 3 },
    structuredClone(RESULT),
  ];
  const platform = { async discoverLocalInferenceEndpoints() { return results.shift()!; } } as unknown as IPlatformService;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <LocalInferenceDiscoveryCard addedBaseUrls={[]} onAdd={async () => { throw new Error("synthetic"); }} />
        </PlatformProvider>,
      ),
    );
    const search = () => container.querySelector<HTMLButtonElement>('[data-testid="local-inference-discovery-search"]')!;
    await act(async () => search().click());
    await flush();
    assert.match(container.querySelector('[data-testid="local-inference-discovery-state"]')?.textContent ?? "", /not available/u);
    await act(async () => search().click());
    await flush();
    assert.ok(container.querySelector('[data-testid="local-inference-discovery-empty"]'));
    assert.equal(container.querySelector('[data-testid="local-inference-discovery-state"]'), null);
    await act(async () => search().click());
    await flush();
    const add = container.querySelector<HTMLButtonElement>('[data-testid="local-inference-discovery-add"]')!;
    await act(async () => add.click());
    await flush();
    assert.match(container.querySelector('[role="alert"]')?.textContent ?? "", /Nothing was saved/u);
  } finally {
    await act(async () => root.unmount());
  }
});

test("without the desktop platform the card is absent", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<LocalInferenceDiscoveryCard addedBaseUrls={[]} onAdd={async () => {}} />));
    assert.equal(container.querySelector('[data-testid="local-inference-discovery"]'), null);
  } finally {
    await act(async () => root.unmount());
  }
});
