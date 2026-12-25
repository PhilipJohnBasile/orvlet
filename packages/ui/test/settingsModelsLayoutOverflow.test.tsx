// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
//
// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/settingsModelsLayoutOverflow.test.tsx
// Regression coverage for right-edge horizontal clipping / containment and collapsed-sidebar
// overlay stacking in Settings & Models pages (specs/clean-pro-ui.md,
// specs/model-library-ratings-sort-filter.md, specs/roofline-and-concurrency-bench.md).
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { OrvletEngineModel, OrvletEngineSupervisorState } from "@orvlet/shared";
import { PageSection, PageShell } from "../src/components/ui/page-shell.js";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../src/components/ui/select.js";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "../src/components/ui/tabs.js";
import { RooflineSimulator } from "../src/models/RooflineSimulator.js";
import { ConcurrencyKneeCard } from "../src/settings/ConcurrencyKneeCard.js";
import { SettingsGroupCard, SettingsRow } from "../src/settings/SettingsPageParts.js";
import { OrvletEngineModelRow } from "../src/settings/local-models/OrvletEngineModelRow.js";
import { DEFAULT_ENGINE_LOAD_CHOICES } from "../src/settings/local-models/engineRuntimeShared.js";
import { EncryptedModelVaultsCard } from "../src/settings/model-library/EncryptedModelVaultsCard.js";
import { LibraryTab } from "../src/settings/model-library/LibraryTab.js";
import { ModelLibraryFolders } from "../src/settings/model-library/ModelLibraryFolders.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";

function mount(element: React.ReactElement) {
  const doc = testDom.window.document;
  const container = doc.createElement("div");
  doc.body.appendChild(container);
  const root = createRoot(container);
  act(() => {
    root.render(element);
  });
  return {
    container,
    cleanup() {
      act(() => root.unmount());
      container.remove();
    },
  };
}

function classTokens(element: Element | null): Set<string> {
  assert.ok(element, "expected DOM element to exist");
  return new Set((element.getAttribute("class") ?? "").split(/\s+/u).filter(Boolean));
}

function zIndexFromClass(source: string, anchor: string): number {
  const index = source.indexOf(anchor);
  assert.ok(index >= 0, `expected anchor ${anchor} in source`);
  const snippet = source.slice(index, index + 240);
  const match = /\bz-(\d+)\b/u.exec(snippet);
  assert.ok(match, `expected z-<n> after ${anchor}`);
  return Number(match[1]);
}

test("Settings/Models shell enforces min-w-0 containment and keeps DesktopTopOverlay above settings host", () => {
  const overlaySource = readFileSync(resolve("packages/ui/src/DesktopTopOverlay.tsx"), "utf8");
  const layoutSource = readFileSync(resolve("packages/ui/src/app-shell/WorkspaceShellLayout.tsx"), "utf8");
  const layerSource = readFileSync(resolve("packages/ui/src/root/WorkspaceSettingsLayer.tsx"), "utf8");
  const settingsPageSource = readFileSync(resolve("packages/ui/src/SettingsPage.tsx"), "utf8");
  const browseTabSource = readFileSync(resolve("packages/ui/src/settings/model-library/BrowseTab.tsx"), "utf8");
  const browseSearchSource = readFileSync(resolve("packages/ui/src/settings/model-library/BrowseSearchHeader.tsx"), "utf8");
  const browseFiltersSource = readFileSync(resolve("packages/ui/src/settings/model-library/BrowseFiltersBar.tsx"), "utf8");

  // Collapsed-sidebar overlay stacking: DesktopTopOverlay must outrank [data-settings-host] (z-20)
  // so sidebar toggle and back/forward remain visible and clickable over Settings/Models, and must
  // publish its live measured width so collapsed window bars clear the notification/new-task cluster.
  const overlayZ = zIndexFromClass(overlaySource, "@container/topoverlayer");
  const settingsHostZ = zIndexFromClass(layoutSource, 'data-settings-host="true"');
  assert.ok(
    overlayZ > settingsHostZ,
    `DesktopTopOverlay z-${overlayZ} must exceed [data-settings-host] z-${settingsHostZ}`,
  );
  assert.match(overlaySource, /DESKTOP_TOP_OVERLAY_INSET_VAR/u);
  assert.match(layoutSource, /\[&_\[data-window-bar\]\]:pl-\[var\(--desktop-top-overlay-inset,/u);

  // Horizontal containment across the Settings/Models host chain (overflow-clip prevents programmatic scroll of WindowBar).
  const hostIdx = layoutSource.indexOf('data-settings-host="true"');
  const hostSnippet = layoutSource.slice(hostIdx, hostIdx + 260);
  assert.match(hostSnippet, /\bmin-w-0\b/u);
  assert.match(hostSnippet, /\boverflow-(?:clip|hidden)\b/u);

  assert.match(layerSource, /\bmin-w-0\b/u);
  assert.match(layerSource, /\boverflow-(?:clip|hidden)\b/u);

  const settingsRootIdx = settingsPageSource.indexOf("data-testid={TID_SETTINGS_PAGE}");
  const settingsRootSnippet = settingsPageSource.slice(settingsRootIdx, settingsRootIdx + 240);
  assert.match(settingsRootSnippet, /\bmin-w-0\b/u);
  assert.match(settingsRootSnippet, /\boverflow-(?:clip|hidden)\b/u);
  assert.equal(/\bw-screen\b/u.test(settingsPageSource), false, "SettingsPage must not use w-screen");

  // Browse split pane and filter grid must respond to container width rather than viewport width.
  assert.match(browseTabSource, /@container\/browse-split/u);
  assert.match(browseTabSource, /@3xl\/browse-split:grid-cols-\[minmax\(288px,348px\)_minmax\(0,1fr\)\]/u);
  assert.match(browseSearchSource, /@container\/browse-search/u);
  assert.match(browseFiltersSource, /@2xl\/browse-search:grid-cols-/u);
});

test("Shared PageShell, Tabs, SelectTrigger, and SettingsRow primitives enforce shrink/wrap containment", () => {
  const { container, cleanup } = mount(
    <PageShell title="Model library" actions={<button type="button">Refresh</button>} width="wide">
      <PageSection title="Storage" actions={<button type="button">Check now</button>}>
        <SettingsGroupCard>
          <SettingsRow
            label="Default model"
            controlLayout="wide"
            control={
              <Select value="long">
                <SelectTrigger className="w-full" data-testid="test-select-trigger">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="long">Q8 K + TurboQuant-3 V (~5.5 b/el)</SelectItem>
                </SelectContent>
              </Select>
            }
          />
        </SettingsGroupCard>
      </PageSection>
      <Tabs value="library">
        <TabsList>
          <TabsTrigger value="library">Library</TabsTrigger>
        </TabsList>
        <TabsContent value="library">Content</TabsContent>
      </Tabs>
    </PageShell>,
  );
  try {
    assert.ok(classTokens(container.querySelector('[data-slot="page-shell"]')).has("min-w-0"));
    assert.ok(classTokens(container.querySelector('[data-slot="page-section"]')).has("min-w-0"));
    assert.ok(classTokens(container.querySelector('[data-slot="settings-group"]')).has("min-w-0"));
    assert.ok(classTokens(container.querySelector('[data-slot="tabs"]')).has("min-w-0"));
    assert.ok(classTokens(container.querySelector('[data-slot="tabs-content"]')).has("min-w-0"));

    const triggerClasses = classTokens(container.querySelector('[data-testid="test-select-trigger"]'));
    assert.ok(triggerClasses.has("min-w-0"), "SelectTrigger must allow flex/grid shrinking");
    assert.ok(triggerClasses.has("max-w-full"), "SelectTrigger must not exceed container width");
    assert.ok(triggerClasses.has("overflow-hidden"), "SelectTrigger must clip long option labels internally");

    const rowControlClasses = classTokens(container.querySelector("[data-settings-row-control]"));
    assert.ok(rowControlClasses.has("min-w-[min(17.5rem,100%)]"), "wide SettingsRow must cap min-width at 100%");
    assert.equal(rowControlClasses.has("min-w-70"), false, "wide SettingsRow must not force rigid 280px overflow");
  } finally {
    cleanup();
  }
});

test("RooflineSimulator and ConcurrencyKneeCard use container-responsive grids with min-w-0 tracks", () => {
  const { container, cleanup } = mount(
    <>
      <RooflineSimulator
        hardware={{ platform: "darwin", architecture: "arm64", chipName: "Apple M5 Max" }}
        memoryTotalBytes={128 * 1024 ** 3}
      />
      <ConcurrencyKneeCard defaultBaseUrl="http://127.0.0.1:8080/v1" />
    </>,
  );
  try {
    const roofline = container.querySelector('[data-testid="roofline-simulator"]');
    const rooflineClasses = classTokens(roofline);
    assert.ok(rooflineClasses.has("@container/roofline"));
    assert.ok(rooflineClasses.has("min-w-0"));

    const rooflineGrids = [...(roofline?.querySelectorAll("div.grid") ?? [])];
    assert.ok(rooflineGrids.length >= 4, "expected roofline parameter, slider, readout, chart, and receipt grids");
    for (const grid of rooflineGrids) {
      const cls = grid.getAttribute("class") ?? "";
      assert.equal(
        /\b(?:sm|md|lg):grid-cols-/u.test(cls),
        false,
        `RooflineSimulator grid must use @container breakpoints instead of viewport breakpoints: ${cls}`,
      );
      for (const child of [...grid.children]) {
        assert.ok(
          classTokens(child).has("min-w-0"),
          `RooflineSimulator grid child <${child.tagName.toLowerCase()}> must have min-w-0`,
        );
      }
    }

    const knee = container.querySelector('[data-testid="concurrency-knee-card"]');
    const kneeClasses = classTokens(knee);
    assert.ok(kneeClasses.has("@container/concurrency-knee"));
    assert.ok(kneeClasses.has("min-w-0"));
    for (const label of [...(knee?.querySelectorAll("div.grid > label") ?? [])]) {
      assert.ok(classTokens(label).has("min-w-0"), "ConcurrencyKneeCard input label must have min-w-0");
    }
  } finally {
    cleanup();
  }
});

test("LibraryTab, ModelLibraryFolders, EncryptedModelVaultsCard, and OrvletEngineModelRow wrap cleanly without overflow", async () => {
  const GIB = 1024 ** 3;
  const longModel: OrvletEngineModel = {
    id: "GreenBitAI--GLM-5.3-Flash-4bit-paged-ultra-long-identifier-check",
    name: "GreenBitAI--GLM-5.3-Flash-4bit-paged",
    source: "orvlet",
    format: "mlx",
    path: "/Users/example/Library/Application Support/Orvlet/models/GreenBitAI--GLM-5.3-Flash-4bit-paged",
    sizeBytes: 18 * GIB,
    quantization: "4-bit",
    kind: "chat",
    readiness: "Ready",
    contextTokens: 131_072,
    capabilities: ["text", "tools", "reasoning", "vision"],
    layers: 48,
    kvHeads: 8,
    headSize: 128,
    license: {
      id: "apache-2.0",
      name: "Apache 2.0",
      category: "permissive",
      requiresAcceptance: false,
      summary: "Permissive Apache 2.0 license.",
    },
    deletable: true,
  };
  const engine = {
    process: "running",
    status: {
      state: "ready",
      model: { id: longModel.id },
      conditions: { thermalState: 0 },
    },
  } as unknown as OrvletEngineSupervisorState;
  const platform = {} as unknown as import("@orvlet/shared").IPlatformService;
  const services = {
    providerSettingsService: {
      listOrvletEngineModelBackups: async () => ({ totalBytes: 0, items: [] }),
      getOrvletEngineModelUpgrades: async () => ({ checkedAt: Date.now(), running: false, upgraded: [] }),
    },
  } as unknown as import("@orvlet/services").IServiceAccessor;

  const { container, cleanup } = mount(
    <OrvletIntlProvider>
      <PlatformProvider platform={platform}>
        <ServiceProvider services={services}>
          <LibraryTab
            models={[longModel]}
            logicalCoreCount={16}
            engine={engine}
            memoryTotalBytes={128 * GIB}
            hardware={{ platform: "darwin", architecture: "arm64", chipName: "Apple M5 Max" }}
            apps={[]}
            estimateContext={32_768}
            onEstimateContextChange={() => {}}
            onEngineChange={() => {}}
            onModelsChange={() => {}}
            onRefresh={() => {}}
            onReveal={() => {}}
          />
          <ModelLibraryFolders
            folders={[{ id: "folder-1", path: "/Volumes/ExternalSSD/VeryLongModelLibraryFolderPath/Models" }]}
            status={[]}
            supported
            scanning={false}
            onChoose={async () => null}
            onSave={async () => {}}
            onReveal={async () => {}}
          />
          <EncryptedModelVaultsCard
            vaults={[
              {
                id: "vault-1",
                imagePath: "/Users/example/Vaults/private-weights-archive.sparsebundle",
                state: "mounted",
                mountPath: "/Volumes/OrvletVault",
              },
            ]}
            available
            onChooseDirectory={async () => null}
            onCreate={async () => ({ id: "v", imagePath: "/tmp/v", state: "locked" })}
            onUnlock={async () => ({ id: "v", imagePath: "/tmp/v", state: "mounted" })}
            onLock={async () => ({ id: "v", imagePath: "/tmp/v", state: "locked" })}
            onRefresh={async () => {}}
            onLibraryChanged={async () => true}
            onReveal={async () => {}}
          />
          <OrvletEngineModelRow
            model={longModel}
            isLoaded
            loading={false}
            disabled={false}
            memoryTotalBytes={128 * GIB}
            choices={DEFAULT_ENGINE_LOAD_CHOICES}
            onLoad={() => {}}
            onUseInChat={() => {}}
          />
        </ServiceProvider>
      </PlatformProvider>
    </OrvletIntlProvider>,
  );

  try {
    const detailsToggle = container.querySelector('[data-testid="model-headroom-toggle"]');
    assert.ok(detailsToggle);
    await act(async () => {
      detailsToggle.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    assert.equal(container.querySelector('[data-testid="model-library-row-decisions"]')?.textContent?.trim(), "Typed decisions");
    await act(async () => {
      detailsToggle.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });
    // Open filter panel so its container-responsive grid is mounted and checked too.
    const filtersToggle = container.querySelector('[data-testid="model-library-filters-toggle"]');
    assert.ok(filtersToggle);
    await act(async () => {
      filtersToggle.dispatchEvent(new testDom.window.MouseEvent("click", { bubbles: true, cancelable: true }));
    });

    assert.ok(classTokens(container.querySelector('[data-testid="model-library-library"]')).has("min-w-0"));
    const filterInput = container.querySelector('[data-testid="model-library-filter"]');
    assert.ok(classTokens(filterInput).has("max-w-full"));
    assert.ok(classTokens(filterInput).has("min-w-0"));

    const sortTrigger = container.querySelector('[data-testid="model-library-sort"]');
    const sortWrapper = sortTrigger?.parentElement ?? null;
    assert.ok(classTokens(sortWrapper).has("flex-wrap"), "LibrarySortControls must wrap on narrow panes");
    assert.ok(classTokens(sortWrapper).has("min-w-0"));

    const estimateLabel = container.querySelector('[data-testid="model-library-estimate-context"]')?.closest("label") ?? null;
    assert.ok(classTokens(estimateLabel).has("flex-wrap"), "EstimateContextSelect must allow wrapping");
    assert.ok(classTokens(estimateLabel).has("min-w-0"));

    const filtersPanel = container.querySelector('[data-testid="model-library-filters-panel"]');
    assert.ok(classTokens(filtersPanel).has("@container/library-filters"));
    assert.ok(classTokens(filtersPanel).has("min-w-0"));

    const libraryRow = container.querySelector('[data-testid="model-library-row"]');
    assert.ok(classTokens(libraryRow).has("min-w-0"));

    const foldersRoot = container.querySelector('[data-testid="model-library-folders"]');
    assert.ok(classTokens(foldersRoot?.firstElementChild ?? null).has("flex-wrap"));
    const folderRow = container.querySelector('[data-testid="model-library-folder-row"]');
    assert.ok(classTokens(folderRow?.lastElementChild ?? null).has("flex-wrap"));

    const vaultsRoot = container.querySelector('[data-testid="encrypted-model-vaults"]');
    assert.ok(classTokens(vaultsRoot?.firstElementChild ?? null).has("flex-wrap"));
    const vaultRow = container.querySelector('[data-testid="encrypted-model-vault-row"]');
    assert.ok(classTokens(vaultRow?.lastElementChild ?? null).has("flex-wrap"));

    const engineRow = container.querySelector('[data-testid="orvlet-engine-model"]');
    const engineRowClasses = classTokens(engineRow);
    assert.ok(engineRowClasses.has("flex-wrap"));
    assert.equal(engineRowClasses.has("sm:flex-nowrap"), false, "OrvletEngineModelRow must wrap on narrow panes");
  } finally {
    cleanup();
  }
});
