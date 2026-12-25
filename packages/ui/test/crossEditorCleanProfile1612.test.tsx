// Run with (from packages/ui): node --import tsx --experimental-test-module-mocks --test test/crossEditorCleanProfile1612.test.tsx
// Row 1612 clean-profile first open (specs/cross-editor-compatibility.md, "Default-populated
// marketplace"): with EMPTY settings — no sources, no installed plugins — the starter catalog
// renders every bundled/suggested entry with its source, license and permissions while any
// fetch/XHR attempt fails the test; then one suggested entry goes through its install-time gate
// (the entry's own preview surface wired exactly as PluginStorePage wires it to the real
// add-marketplace store owner): nothing is added before the explicit Add click, and the
// confirmed add reaches the ordinary add-source service operation exactly once. Only the
// IPluginManagementService RPC boundary is a fake; the catalog, the section and the store run
// for real.
import "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IPluginManagementService } from "@orvlet/services";
import type { OrvletPluginMarketplaceSummary } from "@orvlet/shared";
import { listBundledStarterCatalog } from "@orvlet/shared/cross-editor-catalog";
import { BundledStarterCatalogSection } from "../src/settings/BundledStarterCatalogSection.js";
import { usePluginManagementStore } from "../src/store/pluginManagementStore.js";
import { testDom } from "./domGlobals.js";

const pause = () => new Promise((resolve) => setTimeout(resolve, 20));
const WORKSPACE = "/clean-profile-fixture";
const TARGET_SOURCE = "anthropics/claude-plugins-official";
const TARGET_ENTRY_ID = "source:claude-plugins-official";

// --- network traps: any fetch/XHR/beacon attempt is recorded and throws ---------------------
const networkAttempts: string[] = [];
let savedNetwork: {
  fetch: unknown;
  xhr: unknown;
  beacon: unknown;
  winFetch: unknown;
  winXhr: unknown;
} | null = null;

function installNetworkTraps() {
  const win = testDom.window as unknown as Record<string, unknown>;
  const glob = globalThis as unknown as Record<string, unknown>;
  savedNetwork = {
    fetch: glob.fetch,
    xhr: glob.XMLHttpRequest,
    beacon: (glob.navigator as { sendBeacon?: unknown } | undefined)?.sendBeacon,
    winFetch: win.fetch,
    winXhr: win.XMLHttpRequest,
  };
  const trappedFetch = async (input: unknown) => {
    networkAttempts.push(`fetch:${String(input)}`);
    throw new Error(`Network is forbidden in this test (fetch: ${String(input)})`);
  };
  class TrappedXhr {
    open(method: string, url: string) {
      networkAttempts.push(`xhr:${method} ${url}`);
      throw new Error(`Network is forbidden in this test (XHR ${method} ${url})`);
    }
    send() {
      networkAttempts.push("xhr:send");
      throw new Error("Network is forbidden in this test (XHR send)");
    }
    setRequestHeader() {}
    abort() {}
    addEventListener() {}
    removeEventListener() {}
  }
  glob.fetch = trappedFetch;
  win.fetch = trappedFetch;
  glob.XMLHttpRequest = TrappedXhr;
  win.XMLHttpRequest = TrappedXhr;
  const nav = glob.navigator as { sendBeacon?: unknown } | undefined;
  if (nav) {
    nav.sendBeacon = (url: unknown) => {
      networkAttempts.push(`beacon:${String(url)}`);
      throw new Error(`Network is forbidden in this test (beacon: ${String(url)})`);
    };
  }
}

function restoreNetwork() {
  if (!savedNetwork) return;
  const win = testDom.window as unknown as Record<string, unknown>;
  const glob = globalThis as unknown as Record<string, unknown>;
  glob.fetch = savedNetwork.fetch;
  glob.XMLHttpRequest = savedNetwork.xhr;
  win.fetch = savedNetwork.winFetch;
  win.XMLHttpRequest = savedNetwork.winXhr;
  const nav = glob.navigator as { sendBeacon?: unknown } | undefined;
  if (nav) nav.sendBeacon = savedNetwork.beacon;
  savedNetwork = null;
}

// --- fake RPC boundary: a clean profile (no sources, no installed plugins) ------------------
const ADDED_SUMMARY: OrvletPluginMarketplaceSummary = {
  id: "claude-plugins-official",
  name: "Claude plugins directory",
  source: { source: "github", repo: TARGET_SOURCE },
  pluginCount: 0,
};

function makeCleanProfileService(options?: { failAdd?: boolean }) {
  const addCalls: { workspacePath: string; source: string }[] = [];
  let added = false;
  const service = {
    listPlugins: async () => ({ plugins: [], diagnostics: [] }),
    getPluginsOverview: async () => ({
      marketplaces: added ? [ADDED_SUMMARY] : [],
      availablePlugins: [],
      installedPlugins: [],
      restorableBuiltins: [],
      diagnostics: [],
      capability: { supported: true },
    }),
    addPluginMarketplace: async (params: { workspacePath: string; source: string }) => {
      addCalls.push({ workspacePath: params.workspacePath, source: params.source });
      if (options?.failAdd) throw new Error("fixture add failure");
      added = true;
      return { marketplace: ADDED_SUMMARY, diagnostics: [] };
    },
  } as unknown as IPluginManagementService;
  return { service, addCalls };
}

/** Mirrors PluginStorePage's wiring of the section to the real store owner. */
function CleanProfileCatalog({ service }: { service: IPluginManagementService }) {
  const marketplaces = usePluginManagementStore((state) => state.marketplaces);
  const operationId = usePluginManagementStore((state) => state.operationId);
  const addMarketplace = usePluginManagementStore((state) => state.addMarketplace);
  return (
    <BundledStarterCatalogSection
      marketplaces={marketplaces}
      operationId={operationId}
      onAddSuggestedSource={(source) => void addMarketplace(source, service)}
    />
  );
}

function resetStore() {
  usePluginManagementStore.setState({
    workspacePath: null,
    workspaceIdentity: null,
    configScope: null,
    plugins: [],
    marketplaces: [],
    marketplaceAvailabilityKnown: false,
    availablePlugins: [],
    installedPlugins: [],
    restorableBuiltins: [],
    diagnostics: [],
    loading: false,
    error: null,
    lastFailedPluginId: null,
    togglingPluginId: null,
    operationId: null,
    operationVersion: 0,
    describeCache: {},
  });
}

async function mountCleanProfile(service: IPluginManagementService) {
  resetStore();
  // First open, as PluginStorePage does on mount: initialize against the (empty) inventory.
  await act(async () => {
    await usePluginManagementStore.getState().initialize({
      workspacePath: WORKSPACE,
      configScope: "user",
      pluginService: service,
    });
  });
  const container = testDom.window.document.createElement("div");
  testDom.window.document.body.append(container);
  const root = createRoot(container);
  await act(async () => root.render(<CleanProfileCatalog service={service} />));
  await act(async () => pause());
  return {
    container,
    async unmount() {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

function rowsById(container: HTMLElement) {
  const rows = new Map<string, Element>();
  for (const row of container.querySelectorAll("[data-testid='bundled-starter-catalog-entry']")) {
    rows.set(row.getAttribute("data-catalog-entry-id") ?? "", row);
  }
  return rows;
}

async function setSearch(container: HTMLElement, value: string) {
  const input = container.querySelector<HTMLInputElement>(
    "[data-testid='bundled-starter-catalog-search']",
  );
  assert.ok(input, "catalog search renders");
  await act(async () => {
    Object.getOwnPropertyDescriptor(
      testDom.window.HTMLInputElement.prototype,
      "value",
    )!.set!.call(input, value);
    input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
  });
  await act(async () => pause());
}

test("clean profile first open: catalog renders offline with source/license/permissions, no network, nothing added", async () => {
  networkAttempts.length = 0;
  installNetworkTraps();
  const { service, addCalls } = makeCleanProfileService();
  let page: Awaited<ReturnType<typeof mountCleanProfile>> | null = null;
  try {
    page = await mountCleanProfile(service);

    // Clean profile held through initialization: no sources, no installed plugins.
    const state = usePluginManagementStore.getState();
    assert.deepEqual(state.marketplaces, [], "clean profile has no sources");
    assert.deepEqual(state.installedPlugins, [], "clean profile has no installed plugins");
    assert.deepEqual(state.plugins, []);
    assert.deepEqual(state.availablePlugins, []);

    const entries = listBundledStarterCatalog();
    assert.ok(entries.length > 0, "catalog is populated");
    const rows = rowsById(page.container);
    assert.equal(rows.size, entries.length, "exactly the catalog entries render");

    const kinds = new Set(
      [...page.container.querySelectorAll("[data-testid='bundled-starter-catalog-group']")].map(
        (group) => group.getAttribute("data-catalog-kind"),
      ),
    );
    assert.deepEqual(
      [...kinds].sort(),
      ["bundled-clip", "bundled-theme", "curated-listing", "editor-registry", "suggested-source"],
      "all five groups render on first open",
    );

    // Shared bundled-theme metadata lives once on the group note; every entry shows its name,
    // and non-theme entries carry per-row source, license and permission labels.
    const themeGroupText =
      page.container.querySelector('[data-catalog-kind="bundled-theme"]')?.textContent ?? "";
    assert.match(themeGroupText, /included with no download/u);
    assert.match(themeGroupText, /Bundled with Orvlet · Permissions: None/u);
    for (const entry of entries) {
      const row = rows.get(entry.id);
      assert.ok(row, `row renders for ${entry.id}`);
      const text = row.textContent ?? "";
      assert.ok(text.includes(entry.name), `${entry.id} shows its name`);
      if (entry.kind === "bundled-theme") continue;
      assert.ok(
        text.includes(`${entry.source} · License: ${entry.license} · Permissions: ${entry.permissions}`),
        `${entry.id} shows source/license/permissions (got: ${text})`,
      );
      if (entry.kind === "suggested-source" || entry.kind === "editor-registry" || entry.kind === "curated-listing") {
        assert.match(text, /Not loaded/u, `${entry.id} is labeled not loaded`);
      } else {
        assert.match(text, /Included — no download/u, `${entry.id} is labeled included`);
      }
    }
    assert.match(page.container.textContent ?? "", /showing or searching it downloads nothing/u);
    assert.match(
      page.container.textContent ?? "",
      /Pressing Add is the network operation/u,
      "the gate names Add as the only network operation",
    );

    // Rendering and in-memory search stay offline and add nothing.
    await setSearch(page.container, "no-such-catalog-entry-zzz");
    assert.match(page.container.textContent ?? "", /Nothing included matches that search/u);
    assert.equal(rowsById(page.container).size, 0);
    await setSearch(page.container, "");
    assert.equal(rowsById(page.container).size, entries.length, "clearing search restores entries");

    assert.deepEqual(networkAttempts, [], "first open and search make no network call");
    assert.deepEqual(addCalls, [], "rendering adds no source");
    assert.deepEqual(usePluginManagementStore.getState().marketplaces, []);
  } finally {
    await page?.unmount();
    restoreNetwork();
  }
});

test("install-time gate: preview first, confirmed Add goes through the ordinary add-source owner exactly once", async () => {
  networkAttempts.length = 0;
  installNetworkTraps();
  const { service, addCalls } = makeCleanProfileService();
  let page: Awaited<ReturnType<typeof mountCleanProfile>> | null = null;
  try {
    page = await mountCleanProfile(service);
    const target = listBundledStarterCatalog().find((entry) => entry.id === TARGET_ENTRY_ID);
    assert.ok(target, "fixture starter entry exists in the catalog");

    // Consent/preview surface: before any click the entry names what Add will do.
    const rowBefore = rowsById(page.container).get(TARGET_ENTRY_ID);
    assert.ok(rowBefore);
    const preview = rowBefore.textContent ?? "";
    assert.match(preview, /Not loaded/u);
    assert.ok(preview.includes(target.source), "preview shows the source being added");
    assert.ok(preview.includes(`License: ${target.license}`), "preview shows the license");
    assert.ok(
      preview.includes("None until you press Add; adding is the network operation"),
      "preview states the permission gate",
    );
    const addButton = page.container.querySelector<HTMLButtonElement>(
      `[data-testid='bundled-starter-catalog-add'][data-catalog-entry-id='${TARGET_ENTRY_ID}']`,
    );
    assert.ok(addButton, "the entry offers its explicit Add confirmation");
    assert.equal(addButton.disabled, false);

    // Nothing is added before explicit confirmation.
    assert.deepEqual(addCalls, [], "no add-source call before Add is pressed");
    assert.deepEqual(usePluginManagementStore.getState().marketplaces, []);
    assert.deepEqual(networkAttempts, [], "the preview itself is offline");

    await act(async () => addButton.click());
    await act(async () => pause());
    await act(async () => pause());

    // The confirmed add goes through the ordinary add-source owner (store -> service), once.
    assert.deepEqual(
      addCalls,
      [{ workspacePath: WORKSPACE, source: TARGET_SOURCE }],
      "Add calls addPluginMarketplace once with the suggested source",
    );
    const stateAfter = usePluginManagementStore.getState();
    assert.equal(stateAfter.operationId, null, "the add operation completed");
    assert.equal(stateAfter.error, null);
    assert.deepEqual(
      stateAfter.marketplaces.map((marketplace) => marketplace.id),
      ["claude-plugins-official"],
      "the store reloaded with the newly added source",
    );

    const rowAfter = rowsById(page.container).get(TARGET_ENTRY_ID);
    assert.ok(rowAfter);
    assert.match(rowAfter.textContent ?? "", /Added/u, "the added entry flips to Added");
    assert.equal(
      page.container.querySelector(
        `[data-testid='bundled-starter-catalog-add'][data-catalog-entry-id='${TARGET_ENTRY_ID}']`,
      ),
      null,
      "an added source offers no second Add",
    );
    const otherAdds = page.container.querySelectorAll(
      "[data-testid='bundled-starter-catalog-add']",
    );
    assert.ok(otherAdds.length > 0, "other suggested sources remain not loaded and addable");
    assert.deepEqual(networkAttempts, [], "no fetch/XHR was used; the service is the network boundary");
  } finally {
    await page?.unmount();
    restoreNetwork();
  }
});

test("install-time gate failure: a refused add leaves the entry not loaded and surfaces the error", async () => {
  networkAttempts.length = 0;
  installNetworkTraps();
  const { service, addCalls } = makeCleanProfileService({ failAdd: true });
  let page: Awaited<ReturnType<typeof mountCleanProfile>> | null = null;
  try {
    page = await mountCleanProfile(service);
    const addButton = page.container.querySelector<HTMLButtonElement>(
      `[data-testid='bundled-starter-catalog-add'][data-catalog-entry-id='${TARGET_ENTRY_ID}']`,
    );
    assert.ok(addButton);
    await act(async () => addButton.click());
    await act(async () => pause());
    await act(async () => pause());

    assert.equal(addCalls.length, 1, "the confirmed add was attempted once");
    assert.match(usePluginManagementStore.getState().error ?? "", /fixture add failure/u);
    assert.deepEqual(usePluginManagementStore.getState().marketplaces, [], "nothing was added");
    const row = rowsById(page.container).get(TARGET_ENTRY_ID);
    assert.ok(row);
    assert.match(row.textContent ?? "", /Not loaded/u, "the entry stays not loaded after failure");
    assert.deepEqual(networkAttempts, []);
  } finally {
    await page?.unmount();
    restoreNetwork();
  }
});
