// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpBundledServerEntry.row1990.test.tsx
// specs/media-edit-mcp.md, "Built-in entry": Settings > MCP > Add from lists the bundled media-edit server; picking it
// opens the prefilled new-server form and saves nothing until the user presses Save.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { BundledMcpServer, IPlatformService } from "@orvlet/shared";
import { registerHooks } from "node:module";
import type { IServiceAccessor } from "@orvlet/services";

registerHooks({
  load(url, context, nextLoad) {
    if (/\.(png|jpe?g|gif|webp|svg)(\?.*)?$/u.test(url)) {
      return { format: "module", source: `export default ${JSON.stringify(url)};`, shortCircuit: true };
    }
    return nextLoad(url, context);
  },
});
const { ServiceProvider } = await import("../src/hooks/useServices.js");
const { PlatformProvider } = await import("../src/hooks/usePlatform.js");
const { TabStoreProvider } = await import("../src/store/TabStoreProvider.js");
const { OrvletIntlProvider } = await import("../src/i18n/IntlProvider.js");
const { TooltipProvider } = await import("../src/components/ui/tooltip.js");
const { McpSettingsSection } = await import("../src/settings/McpSettingsSection.js");
const { setMcpStoreDirectoryService, setMcpStorePlatform, useMcpStore } = await import("../src/store/mcpStore.js");
const { loadCliMcpFromUserDirectory, saveCliMcpToUserDirectory } = await import("../../desktop/src/main/mcpUserDirectory/index.js");

const window = testDom.window;
const document = window.document;
const flush = async (rounds = 6) => {
  for (let index = 0; index < rounds; index += 1) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
};
async function waitFor<T>(read: () => T | null | undefined | false, what: string): Promise<T> {
  for (let attempt = 0; attempt < 100; attempt += 1) {
    const value = read();
    if (value) return value;
    await flush(1);
  }
  throw new Error(`Timed out waiting for ${what}. Page: ${document.body.textContent}`);
}
function click(element: Element | null) {
  assert.ok(element, "element exists");
  (element as HTMLElement).dispatchEvent(new window.MouseEvent("click", { bubbles: true }));
}

const MEDIA: BundledMcpServer = {
  id: "orvlet-media-edit",
  title: "Media editing (ffmpeg)",
  description: "Trim, join and resize with your own ffmpeg.",
  command: "/Applications/Orvlet.app/Contents/MacOS/Orvlet",
  args: ["/Applications/Orvlet.app/Contents/Resources/media-mcp/server.mjs"],
  env: { ELECTRON_RUN_AS_NODE: "1" },
  requires: ["ffmpeg", "ffprobe"],
};

async function render(listBundled: (() => Promise<BundledMcpServer[]>) | undefined) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-bundled-entry-"));
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  const previousFetch = globalThis.fetch;
  const fetches: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    fetches.push(String(input));
    throw new Error("no network in this test");
  }) as typeof fetch;
  const saves: unknown[] = [];
  const services = {
    mcpSyncService: { listWorkspaceMcpServerStatuses: async () => ({ statuses: {} }) },
    pluginManagementService: new Proxy({}, { get: () => async () => ({ plugins: [], marketplaces: [], installedPlugins: [], availablePlugins: [], restorableBuiltins: [], diagnostics: [] }) }),
  } as unknown as IServiceAccessor;
  const platform = {
    openExternal: () => {},
    ...(listBundled ? { listBundledMcpServers: listBundled } : {}),
    loadMcpFromUserDirectory: (payload: never) => loadCliMcpFromUserDirectory(payload),
    saveMcpToUserDirectory: async (payload: Parameters<typeof saveCliMcpToUserDirectory>[0]) => {
      await saveCliMcpToUserDirectory(payload);
      saves.push(structuredClone(payload));
      return { success: true };
    },
  } as unknown as IPlatformService;
  setMcpStoreDirectoryService(null);
  setMcpStorePlatform(platform);
  useMcpStore.setState({ nativeServers: [], servers: [], enabledStates: {}, statusSnapshots: {}, currentProjectPath: "", currentWorkspaceIdentity: undefined, isConfigLoaded: false, deletedPreloadMcpServers: new Set() });
  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <ServiceProvider services={services}>
            <TabStoreProvider>
              <TooltipProvider>
                <McpSettingsSection workspacePath={join(dir, "project")} scopeFilter="user" parentScopeKey="user" workspaceTabs={[]} searchQuery="" />
              </TooltipProvider>
            </TabStoreProvider>
          </ServiceProvider>
        </PlatformProvider>
      </OrvletIntlProvider>,
    ),
  );
  await flush();
  return {
    dir,
    saves,
    fetches,
    configPath: join(dir, ".orvlet", "cli", "config.json"),
    unmount: async () => {
      await act(async () => root.unmount());
      setMcpStorePlatform(null);
      globalThis.fetch = previousFetch;
      if (previousHome === undefined) delete process.env.HOME;
      else process.env.HOME = previousHome;
      await rm(dir, { recursive: true, force: true });
    },
  };
}

async function openAddFrom() {
  const addFrom = await waitFor(() => document.querySelector("[data-testid=mcp-add-from-menu]"), "the Add from menu");
  await act(async () => {
    addFrom.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
}

test("Add from offers the bundled media server; picking opens the prefilled form and saves nothing until Save", async () => {
  const harness = await render(async () => [MEDIA]);
  try {
    await openAddFrom();
    const item = await waitFor(() => document.querySelector("[data-testid=mcp-bundled-server-open]"), "the bundled entry");
    assert.equal(item.getAttribute("data-bundled-server-id"), "orvlet-media-edit");
    assert.match(item.textContent ?? "", /Media editing \(ffmpeg\)/u);
    click(item);
    const note = await waitFor(() => document.querySelector("[data-testid=mcp-registry-draft-note][data-draft-origin=bundled]"), "the origin note");
    assert.match(note.textContent ?? "", /ships inside Orvlet and runs locally with no network/u);
    assert.match(note.textContent ?? "", /ffmpeg and ffprobe already installed on this Mac; Orvlet does not ship them/u);
    assert.match(note.textContent ?? "", /not enabled until you press Save/u);
    const values = ([...document.querySelectorAll("input, textarea")] as Array<HTMLInputElement | HTMLTextAreaElement>).map((field) => field.value);
    assert.ok(values.includes("orvlet-media-edit"), "the name is prefilled");
    assert.ok(values.includes(MEDIA.command), "the command is the app executable");
    assert.ok(values.includes(MEDIA.args[0]!), "the argument is the bundled script");
    assert.ok(values.some((value) => value.includes("ELECTRON_RUN_AS_NODE")), "the Node-mode env is prefilled");
    assert.equal(harness.saves.length, 0, "nothing is saved or enabled by picking the entry");
    await waitFor(() => !document.querySelector("[data-testid=mcp-bundled-server-open]"), "menu closed");

    const save = ([...document.querySelectorAll("button")] as HTMLButtonElement[]).find((button) => /^Save$/u.test(button.textContent ?? ""));
    await act(async () => click(save ?? null));
    await waitFor(() => harness.saves.length === 1, "the save through Main");
    const config = JSON.parse(await readFile(harness.configPath, "utf8")) as { mcp?: { servers?: Record<string, Record<string, unknown>> } };
    const saved = config.mcp?.servers?.["orvlet-media-edit"];
    assert.ok(saved, JSON.stringify(config));
    assert.equal(saved.command, MEDIA.command);
    assert.deepEqual(saved.args, MEDIA.args);
    assert.deepEqual(harness.fetches, [], "the renderer made no network request");
  } finally {
    await harness.unmount();
  }
});

test("without the bundled script (no entry) or on a host without the platform operation, Add from offers nothing extra", async () => {
  for (const list of [async () => [] as BundledMcpServer[], undefined]) {
    const harness = await render(list);
    try {
      await openAddFrom();
      await waitFor(() => document.querySelector("[data-testid=mcp-registry-open]"), "the registry item");
      assert.equal(document.querySelector("[data-testid=mcp-bundled-server-open]"), null);
    } finally {
      await harness.unmount();
    }
  }
});
