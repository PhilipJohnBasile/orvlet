// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginSurfaceCapabilitiesRow1507.test.ts
// Row 1507 (specs/plugin-surfaces.md, "Declared capabilities" and "Lifecycle"): the bridge of a
// plugin surface announces and performs only the declared host-mediated actions, refuses the rest
// before anything is shown or run, validates what the Host granted (fail closed), says in the tab
// header what the page can do, and open tabs close or reload after plugin changes.
import assert from "node:assert/strict";
import test from "node:test";
import type { IPluginManagementService } from "@orvlet/services";
import {
  parseGrantedPluginSurfaceCapabilities,
  pluginPanelFileSchema,
  pluginViewFileSchema,
  pluginViewerFileSchema,
  resolvePluginSurfaceCapabilities,
  type PluginSurfaceCapability,
  type PluginSurfaceEntry,
} from "@orvlet/shared/plugin-surfaces";
import {
  MCP_APP_ERRORS,
  McpAppBridgeHost,
  type JsonRpcMessage,
  type McpAppBridgePorts,
} from "../src/artifacts/mcpAppBridge.js";
import {
  describePluginSurfaceCapabilities,
  handlePluginSurfaceToolCall,
  pluginSurfaceActionRefusal,
  pluginSurfaceHeaderText,
} from "../src/plugin-surfaces/pluginSurfaceBridge.js";
import {
  addPluginSurfacesChangedListener,
  decidePluginSurfaceRecheck,
  notifyPluginSurfacesChanged,
  PLUGIN_NOT_ENABLED_TEXT,
  PLUGIN_SURFACE_GONE_TEXT,
  pluginSurfaceAvailability,
} from "../src/plugin-surfaces/pluginSurfaceLifecycle.js";
import type { PluginManagementState } from "../src/store/pluginManagementStore.js";
import { runWorkspaceOperation } from "../src/store/pluginManagementStoreLoading.js";

/** A plugin surface's bridge, wired as `PluginSurfaceView` wires it. */
function surfaceBridge(capabilities: readonly PluginSurfaceCapability[] | null) {
  const posted: JsonRpcMessage[] = [];
  const effects: string[] = [];
  const ports: McpAppBridgePorts = {
    serverName: "plugin:counter@local",
    toolName: "counter",
    hostVersion: "test",
    theme: "light",
    isAppCallableTool: () => true,
    callTool: (name, args) =>
      handlePluginSurfaceToolCall(name, args, async (request) => {
        effects.push(`storage:${request.op}`);
        return request.op === "get" ? { found: false } : { ok: true as const };
      }),
    readResource: async (uri) => ({ contents: [{ uri, text: "<p/>" }] }),
    confirmOpenLink: async (url) => {
      effects.push(`confirm:${url}`);
      return true;
    },
    openLink: (url) => effects.push(`open:${url}`),
    suggestMessage: (text) => effects.push(`suggest:${text}`),
    onSizeChanged: () => {},
    log: () => {},
    post: (message) => posted.push(message),
    ...(capabilities === null ? {} : { refuseAction: (action) => pluginSurfaceActionRefusal(capabilities, action) }),
  };
  const bridge = new McpAppBridgeHost(ports, { input: {}, result: null, standalone: true });
  const request = async (id: number, method: string, params: unknown = {}) => {
    await bridge.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return posted.find((message) => message.id === id);
  };
  return { request, effects };
}

/** The result of an answered request (fails the test when there is none). */
function resultOf(message: JsonRpcMessage | undefined): Record<string, unknown> {
  assert.ok(message && typeof message.result === "object" && message.result !== null, JSON.stringify(message));
  return message.result as Record<string, unknown>;
}

const OPEN = ["ui/open-link", { url: "https://example.com/docs" }] as const;
const MESSAGE = ["ui/message", { role: "user", content: [{ type: "text", text: "Summarize the board" }] }] as const;
const STORE = ["tools/call", { name: "orvlet_storage_set", arguments: { key: "count", value: 1 } }] as const;

test("declarations: three capabilities, default storage, canonical order, runtime validation fails closed", () => {
  assert.deepEqual(resolvePluginSurfaceCapabilities(undefined), ["storage"]);
  assert.deepEqual(resolvePluginSurfaceCapabilities(["suggest-messages", "storage"]), ["storage", "suggest-messages"]);
  assert.deepEqual(resolvePluginSurfaceCapabilities([]), []);
  assert.equal(pluginPanelFileSchema.safeParse({ capabilities: ["storage", "open-links", "suggest-messages"] }).success, true);
  for (const invalid of [
    { capabilities: ["network"] },
    { capabilities: ["storage", "storage"] },
    { capabilities: ["tools"] },
    { capabilities: "storage" },
    {},
    { capabilities: [], connectDomains: ["https://example.com"] },
  ]) {
    assert.equal(pluginPanelFileSchema.safeParse(invalid).success, false, JSON.stringify(invalid));
  }
  assert.equal(
    pluginViewFileSchema.safeParse({ title: "V", entry: "v.html", tools: ["ext__x__*"], capabilities: ["ipc"] }).success,
    false,
  );
  assert.equal(
    pluginViewerFileSchema.safeParse({ title: "V", entry: "v.html", extensions: [".csv"], capabilities: ["open-links"] }).success,
    true,
  );
  // What the renderer received from the Host: anything missing or invalid grants nothing.
  assert.deepEqual(parseGrantedPluginSurfaceCapabilities(["open-links", "storage"]), ["storage", "open-links"]);
  for (const received of [undefined, null, "storage", ["network"], ["storage", "network"], [1], { storage: true }]) {
    assert.deepEqual(parseGrantedPluginSurfaceCapabilities(received), [], JSON.stringify(received) ?? "undefined");
  }
});

test("the bridge announces only declared actions and refuses the rest before anything is shown or run", async () => {
  const storageOnly = surfaceBridge(["storage"]);
  const init = await storageOnly.request(1, "ui/initialize", { protocolVersion: "2025-06-18" });
  assert.deepEqual(
    resultOf(init).hostCapabilities,
    { serverTools: {}, serverResources: {}, logging: {} },
  );
  const link = await storageOnly.request(2, ...OPEN);
  assert.deepEqual(link?.error, { code: MCP_APP_ERRORS.denied, message: "The plugin did not declare open-links for this surface." });
  const message = await storageOnly.request(3, ...MESSAGE);
  assert.deepEqual(message?.error, {
    code: MCP_APP_ERRORS.denied,
    message: "The plugin did not declare suggest-messages for this surface.",
  });
  const stored = await storageOnly.request(4, ...STORE);
  assert.deepEqual(resultOf(stored).structuredContent, { ok: true });
  const shell = await storageOnly.request(5, "tools/call", { name: "Bash", arguments: { command: "id" } });
  assert.equal(resultOf(shell).isError, true, "other tools stay refused");
  assert.deepEqual(storageOnly.effects, ["storage:set"], "no confirmation, link or suggestion happened");

  // Declared nothing (or the Host has not answered yet): every action is refused.
  const bare = surfaceBridge([]);
  assert.deepEqual(
    resultOf(await bare.request(1, "ui/initialize")).hostCapabilities,
    { serverResources: {}, logging: {} },
  );
  const refusedStore = await bare.request(2, ...STORE);
  assert.deepEqual(refusedStore?.error, { code: MCP_APP_ERRORS.denied, message: "The plugin did not declare storage for this surface." });
  await bare.request(3, ...OPEN);
  await bare.request(4, ...MESSAGE);
  assert.deepEqual(bare.effects, []);

  // All three declared: each action goes through Orvlet's own mediation.
  const all = surfaceBridge(["storage", "open-links", "suggest-messages"]);
  assert.deepEqual(
    resultOf(await all.request(1, "ui/initialize")).hostCapabilities,
    { openLinks: {}, serverTools: {}, serverResources: {}, logging: {} },
  );
  assert.deepEqual((await all.request(2, ...OPEN))?.result, {});
  assert.deepEqual((await all.request(3, ...MESSAGE))?.result, {});
  await all.request(4, ...STORE);
  assert.deepEqual(all.effects, [
    "confirm:https://example.com/docs",
    "open:https://example.com/docs",
    "suggest:Summarize the board",
    "storage:set",
  ]);
  const unsafe = await all.request(5, "ui/open-link", { url: "file:///etc/passwd" });
  assert.equal(unsafe?.error?.code, MCP_APP_ERRORS.invalidParams, "a declared action keeps its own rules");

  // There is no method for network, model, download or context access, declared or not.
  for (const [index, method] of ["sampling/createMessage", "ui/download-file", "ui/update-model-context", "fetch", "ipc/send"].entries()) {
    assert.equal((await all.request(100 + index, method))?.error?.code, MCP_APP_ERRORS.methodNotFound, method);
  }

  // MCP Apps that are not plugin surfaces are unchanged.
  const mcpApp = surfaceBridge(null);
  assert.deepEqual(
    resultOf(await mcpApp.request(1, "ui/initialize")).hostCapabilities,
    { openLinks: {}, serverTools: {}, serverResources: {}, logging: {} },
  );
  assert.deepEqual((await mcpApp.request(2, ...OPEN))?.result, {});
});

test("the tab header says what the page can do", () => {
  assert.equal(describePluginSurfaceCapabilities(["storage"]), "It can only keep its own data.");
  assert.equal(
    describePluginSurfaceCapabilities(["suggest-messages", "storage", "open-links"]),
    "It can only keep its own data, ask to open links and suggest messages.",
  );
  assert.equal(describePluginSurfaceCapabilities(["open-links"]), "It can only ask to open links.");
  assert.equal(describePluginSurfaceCapabilities([]), "It cannot keep data, open links or suggest messages.");
  assert.equal(
    pluginSurfaceHeaderText("panel", ["storage"]),
    "Runs in a sandbox without network or file access. It can only keep its own data.",
  );
  assert.equal(pluginSurfaceHeaderText("panel", null), "Runs in a sandbox without network or file access.");
  assert.equal(
    pluginSurfaceHeaderText("view", ["storage"]),
    "Runs in a sandbox without network or file access. It sees this call's input and result with secrets removed. It can only keep its own data.",
  );
  assert.equal(
    pluginSurfaceHeaderText("viewer", []),
    "Runs in a sandbox without network or file access. It sees this file's name and text with secrets removed. It cannot keep data, open links or suggest messages.",
  );
});

test("open tabs close when the plugin or surface is gone and reload when the declaration changed", () => {
  const target = { pluginId: "counter@local", surfaceKind: "panel" as const, surfaceId: "counter" };
  const entry = (overrides: Partial<PluginSurfaceEntry> = {}): PluginSurfaceEntry => ({
    pluginId: "counter@local",
    pluginName: "Counter",
    kind: "panel",
    id: "counter",
    title: "Counter",
    capabilities: ["storage"],
    ...overrides,
  });
  assert.deepEqual(pluginSurfaceAvailability([], target), { status: "unavailable", message: PLUGIN_NOT_ENABLED_TEXT });
  assert.deepEqual(
    pluginSurfaceAvailability([entry({ id: "other" })], target),
    { status: "unavailable", message: PLUGIN_SURFACE_GONE_TEXT },
  );
  assert.deepEqual(
    pluginSurfaceAvailability([entry({ capabilities: undefined, error: "panels/counter.json is invalid: x" })], target),
    { status: "unavailable", message: "panels/counter.json is invalid: x" },
  );
  assert.deepEqual(pluginSurfaceAvailability([entry({ pluginId: "else@local" })], target).status, "unavailable");
  assert.deepEqual(pluginSurfaceAvailability([entry()], target), { status: "available", capabilities: ["storage"] });
  assert.deepEqual(
    pluginSurfaceAvailability([entry({ capabilities: ["network" as never] })], target),
    { status: "available", capabilities: [] },
    "a listing's invalid capabilities grant nothing",
  );

  const available = { status: "available" as const, capabilities: ["storage" as const] };
  const gone = { status: "unavailable" as const, message: PLUGIN_NOT_ENABLED_TEXT };
  assert.deepEqual(decidePluginSurfaceRecheck(gone, { state: "running", capabilities: ["storage"] }), {
    kind: "close",
    message: PLUGIN_NOT_ENABLED_TEXT,
  });
  assert.deepEqual(decidePluginSurfaceRecheck(gone, { state: "loading" }).kind, "close");
  assert.deepEqual(decidePluginSurfaceRecheck(available, { state: "running", capabilities: ["storage"] }), { kind: "keep" });
  assert.deepEqual(
    decidePluginSurfaceRecheck(available, { state: "running", capabilities: ["storage", "open-links"] }),
    { kind: "reload" },
    "a narrower declaration reloads the page",
  );
  assert.deepEqual(decidePluginSurfaceRecheck(available, { state: "loading" }), { kind: "keep" });
  assert.deepEqual(decidePluginSurfaceRecheck(available, { state: "stopped" }), { kind: "reload" }, "turned on again");
});

test("a successful plugin change in Settings tells open tabs; a failed one does not", async () => {
  const previousWindow = (globalThis as { window?: unknown }).window;
  (globalThis as { window?: unknown }).window = new EventTarget();
  try {
    let changes = 0;
    const remove = addPluginSurfacesChangedListener(() => {
      changes += 1;
    });
    notifyPluginSurfacesChanged();
    assert.equal(changes, 1);

    let state = {
      workspacePath: "/work",
      workspaceIdentity: null,
      configScope: "user",
      operationVersion: 0,
      operationId: null,
    } as unknown as PluginManagementState;
    const get = () => state;
    const set = (partial: Partial<PluginManagementState>) => {
      state = { ...state, ...partial };
    };
    const pluginService = {
      listPlugins: async () => ({ plugins: [], diagnostics: [] }),
      getPluginsOverview: async () => ({
        marketplaces: [],
        availablePlugins: [],
        installedPlugins: [],
        restorableBuiltins: [],
        diagnostics: [],
        capability: { supported: true },
      }),
    } as unknown as IPluginManagementService;
    assert.equal(await runWorkspaceOperation(set, get, pluginService, "plugin:uninstall:counter@local", async () => {}), true);
    assert.equal(changes, 2, "an uninstall re-checks open plugin tabs");
    await runWorkspaceOperation(set, get, pluginService, "plugin:install:counter@local", async () => {
      throw new Error("install failed");
    });
    assert.equal(changes, 2, "a failed operation changes nothing");
    remove();
    notifyPluginSurfacesChanged();
    assert.equal(changes, 2, "a removed listener hears nothing");
  } finally {
    (globalThis as { window?: unknown }).window = previousWindow;
  }
});
