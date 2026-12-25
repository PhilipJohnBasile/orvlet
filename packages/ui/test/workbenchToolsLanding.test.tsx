import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test, { type TestContext } from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import { FolderIcon } from "lucide-react";
import type { OrvletPluginInfo, OrvletPluginsListResult, OrvletPluginReferenceCatalogEntry } from "@orvlet/shared";
import { createTestSettingsServices, TestProviders } from "./providerTestHarness.js";
import { WorkbenchToolsLanding } from "../src/app-shell/WorkbenchToolsLanding.js";
import { workbenchInstalledTools, workbenchPluginMention } from "../src/app-shell/workbenchToolsLandingModel.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";

const plugin = (id: string, overrides: Partial<OrvletPluginInfo> = {}): OrvletPluginInfo => ({
  id, name: id, enabled: true, source: "fixture", marketplace: "fixture", rootPath: "/synthetic/plugin",
  skillRootCount: 1, commandRootCount: 0, mcpServerNames: [], ...overrides,
});
const reply = (plugins: OrvletPluginInfo[] = []): OrvletPluginsListResult => ({ plugins, diagnostics: [], nonPluginMcpServerNames: [] });
const reference = (pluginId: string, overrides: Partial<OrvletPluginReferenceCatalogEntry> = {}): OrvletPluginReferenceCatalogEntry => ({
  pluginId, name: "canonical-name", marketplace: "fixture", enabled: true, conflictingPluginIds: [], skillQualifiedNames: [], mcpServerNames: [], subagentNames: [], ...overrides,
});

test("installed tools exclude missing packages and deduplicate configured MCP names without claiming connection", () => {
  const entries = workbenchInstalledTools({ ...reply([
    plugin("enabled", { mcpServerNames: ["shared"] }),
    plugin("disabled", { enabled: false, mcpServerNames: ["off"] }),
    plugin("missing", { packageStatus: "missing", mcpServerNames: ["missing-server"] }),
  ]), nonPluginMcpServerNames: ["shared", "external", "\u0007"] });
  assert.deepEqual(entries.map((entry) => entry.id), ["plugin:disabled", "plugin:enabled", "mcp:external", "mcp:shared"]);
  assert.equal(entries[0]?.detail, "Plugin · Disabled");
  assert.equal(entries[2]?.detail, "Configured MCP server");
  assert.deepEqual(entries[1]?.target, { section: "plugins", pluginId: "enabled" });
});

type Props = Partial<React.ComponentProps<typeof WorkbenchToolsLanding>>;
async function mount(t: TestContext, list: (params: unknown) => Promise<OrvletPluginsListResult>, props: Props = {}, references: OrvletPluginReferenceCatalogEntry[] = []) {
  const container = document.createElement("div");
  document.body.appendChild(container);
  const root = createRoot(container);
  const calls: unknown[] = [];
  const referenceCalls: unknown[] = [];
  const services = createTestSettingsServices(
    {},
    {
      pluginManagementService: {
        listPlugins: (params: unknown) => { calls.push(params); return list(params); },
        getPluginReferenceCatalog: async (params: unknown) => { referenceCalls.push(params); return { authority: "session", plugins: references }; },
      },
      orvletAgentService: {
        onAgentRuntimeRestarted: () => ({ dispose() {} }),
        syncAppRuntimePreferences: async () => undefined,
      },
    },
  );
  const render = async (next: Props = props) => act(async () => root.render(<TestProviders services={services}>
    <TabStoreProvider><WorkbenchToolsLanding workspacePath="/synthetic/project" actions={[]} recent={[]} suggestions={[]} {...next} /></TabStoreProvider>
  </TestProviders>));
  t.after(async () => { await act(async () => root.unmount()); container.remove(); });
  await render();
  return { container, render, calls, referenceCalls };
}

test("mounted installed entries perform only a metadata read; choosing one opens its management target", async (t) => {
  const picked: unknown[] = [];
  const { container, calls } = await mount(t, async () => ({ ...reply([plugin("documents")]), nonPluginMcpServerNames: ["notes"] }), {
    workspaceIdentity: "remote:ssh:a:/synthetic/project", remoteSessionId: "remote-1", onOpenToolSettings: (target) => picked.push(target),
  });
  assert.deepEqual(calls, [{ workspacePath: "/synthetic/project", workspaceIdentity: "remote:ssh:a:/synthetic/project", remoteSessionId: "remote-1" }]);
  assert.deepEqual(picked, []);
  await act(async () => container.querySelector<HTMLButtonElement>('[data-installed-tool-id="plugin:documents"]')!.click());
  await act(async () => container.querySelector<HTMLButtonElement>('[data-installed-tool-id="mcp:notes"]')!.click());
  assert.deepEqual(picked, [{ section: "plugins", pluginId: "documents" }, { section: "mcp" }]);
  assert.equal(calls.length, 1);
});

test("loading, empty success, failed read and partial diagnostics remain distinct", async (t) => {
  let resolve!: (value: OrvletPluginsListResult) => void;
  const pending = await mount(t, () => new Promise((done) => { resolve = done; }));
  assert.match(pending.container.textContent ?? "", /Loading installed tools/);
  assert.doesNotMatch(pending.container.textContent ?? "", /No installed tools found/);
  await act(async () => resolve(reply()));
  assert.match(pending.container.textContent ?? "", /No installed tools found/);
  const failed = await mount(t, async () => { throw new Error("synthetic failure"); });
  assert.match(failed.container.textContent ?? "", /Installed tools could not be loaded/);
  assert.doesNotMatch(failed.container.textContent ?? "", /No installed tools found/);
  const partial = await mount(t, async () => ({ ...reply(), diagnostics: [{ code: "read-failure", message: "synthetic", severity: "error" }] }));
  assert.match(partial.container.textContent ?? "", /Some installed tools could not be read/);
  assert.doesNotMatch(partial.container.textContent ?? "", /No installed tools found/);
});

test("a stale remote result cannot replace a different identity at the same path", async (t) => {
  let resolveA!: (value: OrvletPluginsListResult) => void;
  const fixture = await mount(t, async (params) => (params as { workspaceIdentity?: string }).workspaceIdentity === "remote:a"
    ? new Promise((resolve) => { resolveA = resolve; }) : reply([plugin("B")] ), { workspaceIdentity: "remote:a", remoteSessionId: "a" });
  await fixture.render({ workspaceIdentity: "remote:b", remoteSessionId: "b" });
  await act(async () => resolveA(reply([plugin("A")])));
  assert.ok(fixture.container.querySelector('[data-installed-tool-id="plugin:B"]'));
  assert.equal(fixture.container.querySelector('[data-installed-tool-id="plugin:A"]'), null);
  assert.equal(fixture.calls.length, 2);
});

test("every tool is a direct card with no More menu, and recents and suggestions dispatch the provided callbacks only", async (t) => {
  const clicked: string[] = [];
  const managed: unknown[] = [];
  const fixture = await mount(t, async () => reply(), {
    actions: [
      { id: "files", label: "Files", icon: FolderIcon, active: true, onOpen: () => clicked.push("files") },
      { id: "find", label: "Find in files", icon: FolderIcon, active: false, onOpen: () => clicked.push("find") },
      { id: "side", label: "Side chat", icon: FolderIcon, disabledReason: "Open a chat first", onOpen: () => clicked.push("side") },
    ],
    suggestions: [{ id: "changes", label: "Review 2 changed files", onOpen: () => clicked.push("changes") }],
    recent: [{ id: "synthetic-file", label: "notes.txt", onOpen: () => clicked.push("recent") }],
    onOpenToolSettings: (target) => managed.push(target),
  });
  assert.deepEqual(clicked, []);
  assert.equal(fixture.container.querySelector('[data-testid="workbench-more-tools"]'), null, "no nested More tools menu");
  assert.doesNotMatch(fixture.container.textContent ?? "", /More tools/);
  const files = fixture.container.querySelector<HTMLButtonElement>('[data-side-pane-open-tab-item="files"]')!;
  assert.equal(files.getAttribute("aria-pressed"), "true", "an open tool card is pressed");
  const find = fixture.container.querySelector<HTMLButtonElement>('[data-side-pane-open-tab-item="find"]')!;
  assert.equal(find.getAttribute("aria-pressed"), "false");
  await act(async () => files.click());
  await act(async () => find.click());
  const disabled = fixture.container.querySelector<HTMLButtonElement>('[data-side-pane-open-tab-item="side"]')!;
  assert.equal(disabled.disabled, true);
  assert.equal(disabled.title, "Open a chat first");
  await act(async () => disabled.click());
  await act(async () => fixture.container.querySelector<HTMLButtonElement>('[data-workbench-landing-link="changes"]')!.click());
  await act(async () => fixture.container.querySelector<HTMLButtonElement>('[data-workbench-landing-link="synthetic-file"]')!.click());
  await act(async () => fixture.container.querySelector<HTMLButtonElement>('[data-workbench-manage-tools="plugins"]')!.click());
  await act(async () => fixture.container.querySelector<HTMLButtonElement>('[data-workbench-manage-tools="mcp"]')!.click());
  assert.deepEqual(clicked, ["files", "find", "changes", "recent"]);
  assert.deepEqual(managed, [{ section: "plugins" }, { section: "mcp" }], "the former More menu manage entries are direct buttons");
});

test("Escape returns to existing tabs without creating a task or invoking an integration", async (t) => {
  let back = 0;
  const fixture = await mount(t, async () => reply(), { onBack: () => { back += 1; } });
  assert.equal(document.activeElement?.textContent, "Tools");
  await act(async () => void fixture.container.querySelector('[data-testid="workbench-tools-landing"]')!.dispatchEvent(new testDom.window.KeyboardEvent("keydown", { key: "Escape", bubbles: true, cancelable: true })));
  assert.equal(back, 1);
  assert.equal(fixture.calls.length, 1);
});

test("Use in chat requires the authoritative session catalog and prepares a canonical mention only", async (t) => {
  const picked: unknown[] = [];
  const { container, referenceCalls } = await mount(t, async () => reply([plugin("documents@fixture", { name: "Display name" })]), {
    sessionId: "active-session", onSelectPlugin: (mention) => picked.push(mention),
  }, [reference("documents@fixture")]);
  assert.deepEqual(referenceCalls, [{ workspacePath: "/synthetic/project", sessionId: "active-session" }]);
  assert.deepEqual(picked, []);
  const row = container.querySelector<HTMLButtonElement>('[data-installed-tool-id="plugin:documents@fixture"]')!;
  assert.equal(row.disabled, false);
  await act(async () => row.click());
  assert.deepEqual(picked, [{ id: "plugin:documents@fixture", category: "plugins", label: "canonical-name", value: "documents@fixture", markdown: "[@canonical-name](plugin://documents@fixture)", data: { pluginId: "documents@fixture" } }]);
  assert.equal(referenceCalls.length, 1, "choosing only prepares the mention");
});

test("disabled, managed, ambiguous and absent catalog entries cannot prepare plugin mentions", async (t) => {
  const blocked = [plugin("disabled", { enabled: false }), plugin("managed", { managedBlockReason: "managed" }), plugin("ambiguous"), plugin("absent")];
  const catalog = [reference("disabled"), reference("managed"), reference("ambiguous", { conflictingPluginIds: ["another"] })];
  const picked: unknown[] = [];
  const fixture = await mount(t, async () => reply(blocked), { onSelectPlugin: (mention) => picked.push(mention), onOpenToolSettings: () => {} }, catalog);
  for (const tool of workbenchInstalledTools(reply(blocked))) {
    assert.equal(workbenchPluginMention(tool, catalog.find((item) => item.pluginId === tool.target.pluginId)), null);
    const row = fixture.container.querySelector<HTMLButtonElement>(`[data-installed-tool-id="${tool.id}"]`)!;
    assert.equal(row.disabled, true);
    await act(async () => row.click());
    assert.ok(fixture.container.querySelector(`[aria-label="Manage ${tool.label}"]`), "management remains available");
  }
  assert.deepEqual(picked, []);
});
