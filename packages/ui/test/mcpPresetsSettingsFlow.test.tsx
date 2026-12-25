// specs/mcp-presets.md: the whole Settings → MCP preset flow in a rendered McpSettingsSection, with
// the real Host preset store, the real MCP settings store and Main's real MCP config writer. Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/mcpPresetsSettingsFlow.test.tsx
//
// Presets → Import preset file… → review → Save selected → Use → the prefilled server form → Save
// writes `~/.orvlet/cli/config.json` through the store and Main; the agent (a fake that applies the
// session protocol schema and the adapter's consent rule) reports `oauth_consent_required`; Allow
// sign-in → confirm writes `signInConsent: "allowed"` and the status refresh shows Open authorization.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
// The test runner compiles JSX with the classic runtime.
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import {
  orvletProtocolMcpServerSchema,
  type IPlatformService,
  type OrvletAgentMcpServer,
  type OrvletMcpServerStatusSnapshot,
} from "@orvlet/shared";
import { registerHooks } from "node:module";
import type { IServiceAccessor } from "@orvlet/services";

// Settings imports plugin icons; the test runner has no asset loader, so an asset is its URL.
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
const { useConfirmDialogStore } = await import("../src/store/confirmDialogStore.js");
const { createMcpPresetStore } = await import("../../services/src/mcp-sync/mcpPresetStore.js");
const { loadCliMcpFromUserDirectory, saveCliMcpToUserDirectory } = await import(
  "../../desktop/src/main/mcpUserDirectory/index.js"
);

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

function setText(element: Element | null, value: string) {
  assert.ok(element, "field exists");
  const proto =
    element instanceof window.HTMLTextAreaElement ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
  Object.getOwnPropertyDescriptor(proto, "value")!.set!.call(element, value);
  element.dispatchEvent(new window.Event("input", { bubbles: true }));
}

function buttonByText(text: RegExp): HTMLButtonElement | null {
  return ([...document.querySelectorAll("button")] as HTMLButtonElement[]).find((button) => text.test(button.textContent ?? "")) ?? null;
}

const PRESET_FILE = {
  orvletMcpPresets: 1,
  source: { name: "Team tools" },
  presets: [
    {
      name: "docs",
      title: "Team Docs",
      // A fixed Authorization header is a secret: it is left out, and the user may remove it to
      // sign in with OAuth instead.
      server: { type: "http", url: "https://mcp.example.org/docs", headers: { Authorization: "Bearer sk-live-team-123" } },
    },
    {
      name: "wiki",
      server: {
        type: "http",
        url: "https://wiki.example.org/mcp",
        oauth: { type: "authorization_code", clientId: "orvlet-wiki", clientSecret: "wiki-secret-456" },
      },
    },
  ],
};

interface Harness {
  dir: string;
  configPath: string;
  agentSaw: OrvletAgentMcpServer[];
  saves: unknown[];
  fetches: string[];
  unmount: () => Promise<void>;
}

async function renderSettings(): Promise<Harness> {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-mcp-presets-flow-"));
  const previousHome = process.env.HOME;
  process.env.HOME = dir;
  const presetFile = join(dir, "Downloads", "team-mcp.json");
  await mkdir(join(dir, "Downloads"), { recursive: true });
  await writeFile(presetFile, JSON.stringify(PRESET_FILE));
  const workspacePath = join(dir, "project");
  await mkdir(workspacePath, { recursive: true });

  const previousFetch = globalThis.fetch;
  const fetches: string[] = [];
  globalThis.fetch = (async (input: unknown) => {
    fetches.push(String(input));
    throw new Error("no network in this test");
  }) as typeof fetch;

  const agentSaw: OrvletAgentMcpServer[] = [];
  const saves: unknown[] = [];
  const presetStore = createMcpPresetStore({ filePath: join(dir, ".orvlet", "mcp-presets", "presets.json") });
  const now = () => new Date().toISOString();
  const mcpSyncService = {
    listMcpPresets: () => presetStore.list(),
    inspectMcpPresetFile: (request: { filePath: string }) => presetStore.inspectFile(request),
    saveMcpPresets: (request: { inspectionId: string; keys: string[] }) => presetStore.save(request),
    deleteMcpPreset: (request: { id: string }) => presetStore.remove(request),
    // The agent's mcp/list: the session protocol schema, then the adapter's consent rule.
    listWorkspaceMcpServerStatuses: async (request: { mcpServers?: OrvletAgentMcpServer[] }) => {
      const statuses: Record<string, OrvletMcpServerStatusSnapshot> = {};
      for (const server of request.mcpServers ?? []) {
        const wire = orvletProtocolMcpServerSchema.parse(server);
        agentSaw.push(wire as OrvletAgentMcpServer);
        const oauth = "oauth" in wire ? wire.oauth : undefined;
        const hasAuthorization = "headers" in wire && wire.headers.some((header) => header.name.toLowerCase() === "authorization");
        const signsIn = oauth?.type === "authorization_code" || (!oauth && !hasAuthorization);
        const consent = oauth?.type === "authorization_code" ? oauth.signInConsent : undefined;
        statuses[server.name] =
          signsIn && consent === "ask"
            ? { status: "failed", transport: "http", toolCount: 0, updatedAt: now(), failureKind: "oauth_consent_required" }
            : signsIn
              ? {
                  status: "disconnected",
                  transport: "http",
                  toolCount: 0,
                  updatedAt: now(),
                  authorization: { type: "oauth_authorization_code", authorizationUrl: "https://auth.example.org/authorize?state=1", startedAt: now() },
                }
              : { status: "connected", transport: "http", toolCount: 1, updatedAt: now() };
      }
      return { statuses };
    },
  };
  const services = {
    mcpSyncService,
    // No plugins: every plugin call answers with empty lists.
    pluginManagementService: new Proxy(
      {},
      {
        get: () => async () => ({
          plugins: [],
          marketplaces: [],
          installedPlugins: [],
          availablePlugins: [],
          restorableBuiltins: [],
          diagnostics: [],
        }),
      },
    ),
  } as unknown as IServiceAccessor;

  const platform = {
    selectFile: async () => presetFile,
    openExternal: () => {},
    loadMcpFromUserDirectory: (payload: never) => loadCliMcpFromUserDirectory(payload),
    saveMcpToUserDirectory: async (payload: Parameters<typeof saveCliMcpToUserDirectory>[0]) => {
      const request = structuredClone(payload);
      await saveCliMcpToUserDirectory(payload);
      // Counted once Main has written the file, so the test reads what Main wrote.
      saves.push(request);
      return { success: true };
    },
  } as unknown as IPlatformService;

  setMcpStoreDirectoryService(null);
  setMcpStorePlatform(platform);
  useMcpStore.setState({
    nativeServers: [],
    servers: [],
    enabledStates: {},
    statusSnapshots: {},
    currentProjectPath: "",
    currentWorkspaceIdentity: undefined,
    isConfigLoaded: false,
    deletedPreloadMcpServers: new Set(),
  });

  const root = createRoot(document.getElementById("root")!);
  await act(async () =>
    root.render(
      <OrvletIntlProvider>
        <PlatformProvider platform={platform}>
          <ServiceProvider services={services}>
            <TabStoreProvider>
              <TooltipProvider>
                <McpSettingsSection
                  workspacePath={workspacePath}
                  scopeFilter="user"
                  parentScopeKey="user"
                  workspaceTabs={[]}
                  searchQuery=""
                />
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
    configPath: join(dir, ".orvlet", "cli", "config.json"),
    agentSaw,
    saves,
    fetches,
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

async function importAndUse(key: string): Promise<void> {
  // Presets is in the toolbar's "Add from" menu.
  const addFrom = await waitFor(() => document.querySelector("[data-testid=mcp-add-from-menu]"), "the Add from menu");
  await act(async () => {
    addFrom.dispatchEvent(new window.KeyboardEvent("keydown", { key: "Enter", bubbles: true }));
  });
  click(await waitFor(() => document.querySelector("[data-testid=mcp-presets-open]"), "the Presets item"));
  await flush();
  if (!document.querySelector(`[data-testid=mcp-preset-row]`)) {
    click(await waitFor(() => document.querySelector("[data-testid=mcp-preset-import]:not([disabled])"), "Import preset file"));
    await waitFor(() => document.querySelector("[data-testid=mcp-preset-review]"), "the review");
    for (const candidate of ["docs", "wiki"]) {
      click(document.querySelector(`[data-preset-key='${candidate}'] [role=checkbox]`));
      await flush(1);
    }
    click(await waitFor(() => document.querySelector("[data-testid=mcp-preset-save-selected]:not([disabled])"), "Save selected"));
    await waitFor(() => document.querySelectorAll("[data-testid=mcp-preset-row]").length === 2, "two saved presets");
  }
  const origins = [...document.querySelectorAll("[data-testid=mcp-preset-origin]")].map((node) => node.textContent);
  assert.ok(origins.every((origin) => /^From team-mcp\.json · SHA-256 [0-9a-f]{12} · imported \d{4}-\d{2}-\d{2} · entry “/u.test(origin ?? "")), origins.join("\n"));
  const row = [...document.querySelectorAll("[data-testid=mcp-preset-row]")].find((node) =>
    node.querySelector("[data-testid=mcp-preset-origin]")?.textContent?.endsWith(`entry “${key}”`),
  );
  click(row?.querySelector("[data-testid=mcp-preset-use]") ?? null);
  await waitFor(() => document.querySelector("[data-testid=mcp-registry-draft-note][data-draft-origin=preset]"), "the preset form");
}

async function readSavedServers(configPath: string): Promise<Record<string, Record<string, unknown>>> {
  const config = JSON.parse(await readFile(configPath, "utf8")) as { mcp?: { servers?: Record<string, Record<string, unknown>> } };
  return config.mcp?.servers ?? {};
}

test("Presets → Use → Save keeps asking for consent after the user removes the stripped Authorization header; Allow sign-in records consent", async () => {
  const harness = await renderSettings();
  try {
    await importAndUse("docs");
    const note = document.querySelector("[data-testid=mcp-registry-draft-note]")!;
    assert.match(document.querySelector("[data-testid=mcp-preset-draft-provenance]")?.textContent ?? "", /^From team-mcp\.json · SHA-256/u);
    assert.match(note.textContent ?? "", /header Authorization/u);
    const headers = await waitFor(
      () => document.querySelector("textarea[placeholder*='Authorization']") as HTMLTextAreaElement | null,
      "the headers field",
    );
    assert.deepEqual(JSON.parse(headers.value), { Authorization: "" }, "the secret was left out of the form");

    // The user signs in with OAuth instead of a token: the empty Authorization header goes.
    await act(async () => setText(headers, ""));
    await flush(1);
    await act(async () => click(buttonByText(/^Save$/u)));
    await waitFor(() => harness.saves.length === 1, "the save through Main");

    const saved = (await readSavedServers(harness.configPath)).docs;
    assert.ok(saved, "Main wrote the server");
    assert.equal(saved.url, "https://mcp.example.org/docs");
    assert.deepEqual(saved.oauth, { type: "authorization_code", signInConsent: "ask" }, JSON.stringify(saved));
    assert.doesNotMatch(await readFile(harness.configPath, "utf8"), /sk-live-team-123/u);

    // The agent receives the consent request and stops before any sign-in.
    const reported = await waitFor(() => document.querySelector("[data-testid=mcp-allow-sign-in-docs]"), "Allow sign-in");
    const sent = harness.agentSaw.filter((server) => server.name === "docs").at(-1)!;
    assert.deepEqual("oauth" in sent ? sent.oauth : undefined, { type: "authorization_code", signInConsent: "ask" });
    assert.match(document.body.textContent ?? "", /has not registered a client or started a sign-in/u);

    await act(async () => click(reported));
    const request = await waitFor(() => useConfirmDialogStore.getState().pendingRequest, "the confirmation");
    assert.match(request.title, /Allow sign-in to “docs”/u);
    assert.match(request.description ?? "", /https:\/\/mcp\.example\.org\/docs/u);
    assert.equal(harness.saves.length, 1, "nothing is written before the user confirms");
    await act(async () => useConfirmDialogStore.getState().settleConfirmation(true));
    await waitFor(() => harness.saves.length === 2, "the consent write through Main");
    assert.deepEqual((await readSavedServers(harness.configPath)).docs?.oauth, { type: "authorization_code", signInConsent: "allowed" });
    await waitFor(
      () => document.querySelector("[data-testid^='mcp-open-authorization-button'][data-testid$='docs']"),
      "Open authorization after the refresh",
    );
    const allowed = harness.agentSaw.filter((server) => server.name === "docs").at(-1)!;
    assert.deepEqual("oauth" in allowed ? allowed.oauth : undefined, { type: "authorization_code", signInConsent: "allowed" });
    assert.equal(document.querySelector("[data-testid=mcp-allow-sign-in-docs]"), null);
    assert.deepEqual(harness.fetches, [], "the renderer made no network request");
  } finally {
    await harness.unmount();
  }
});

test("a removed OAuth client secret is entered in JSON mode, as the note says, and the server still asks for consent", async () => {
  const harness = await renderSettings();
  try {
    await importAndUse("wiki");
    const note = document.querySelector("[data-testid=mcp-registry-draft-note]")!;
    assert.match(note.textContent ?? "", /OAuth client secret/u);
    assert.match(
      document.querySelector("[data-testid=mcp-preset-draft-oauth-secret]")?.textContent ?? "",
      /no field for the OAuth client secret.*JSON.*"clientSecret".*"oauth"/u,
    );

    const jsonTab = await waitFor(
      () => [...document.querySelectorAll("[role=tab]")].find((tab) => tab.textContent === "JSON") ?? null,
      "the JSON tab",
    );
    await act(async () => {
      jsonTab.dispatchEvent(new window.MouseEvent("mousedown", { bubbles: true, button: 0 }));
      jsonTab.dispatchEvent(new window.MouseEvent("click", { bubbles: true, button: 0 }));
    });
    const editor = await waitFor(
      () => [...document.querySelectorAll("textarea")].find((area) => /"oauth"/u.test((area as HTMLTextAreaElement).value)) as HTMLTextAreaElement | undefined,
      "the JSON editor with the OAuth settings",
    );
    const draft = JSON.parse(editor.value) as Record<string, { oauth?: Record<string, unknown> }>;
    assert.deepEqual(draft.wiki?.oauth, { type: "authorization_code", clientId: "orvlet-wiki", signInConsent: "ask" });
    draft.wiki!.oauth!.clientSecret = "entered-by-user";
    await act(async () => setText(editor, JSON.stringify(draft, null, 2)));
    await flush(1);
    await act(async () => click(buttonByText(/^Save$/u)));
    await waitFor(() => harness.saves.length === 1, "the save through Main");
    assert.deepEqual((await readSavedServers(harness.configPath)).wiki?.oauth, {
      type: "authorization_code",
      clientId: "orvlet-wiki",
      clientSecret: "entered-by-user",
      signInConsent: "ask",
    });
    await waitFor(() => document.querySelector("[data-testid=mcp-allow-sign-in-wiki]"), "Allow sign-in for the wiki server");
  } finally {
    await harness.unmount();
  }
});
