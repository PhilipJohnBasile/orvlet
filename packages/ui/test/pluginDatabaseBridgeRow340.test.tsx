// Run: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/pluginDatabaseBridgeRow340.test.tsx
// Row 340 (specs/plugin-surfaces.md, "Plugin database" and "Bridge methods for plugin surfaces"):
// the bridge routes `orvlet_db_exec` and `orvlet_db_query` to the Host for the tab's own plugin and
// surface only when the surface declared `database`, refuses storage names without `storage` and
// database names without `database` with -32006 before anything reaches the Host, keeps the header
// sentence, and Settings → Extensions shows a plugin extension's HTTP routes. The last test renders
// the real `PluginSurfaceView` and `McpAppFrame` in JSDOM with a fake Local Host.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import type { IPlatformService, OrvletExtensionInfo } from "@orvlet/shared";
import { MCP_APP_BRIDGE_CHANNEL } from "@orvlet/shared/artifacts";
import type { PluginDatabaseRequest, PluginStorageRequest, PluginSurfaceCapability } from "@orvlet/shared/plugin-surfaces";
import { McpAppBridgeHost, MCP_APP_ERRORS, type JsonRpcMessage, type McpAppBridgePorts } from "../src/artifacts/mcpAppBridge.js";
import { createArtifactSidePaneTab } from "../src/artifacts/openArtifactSidePane.js";
import type { PluginSurfaceArtifactTarget } from "../src/artifacts/artifactSidePaneTab.js";
import { PlatformProvider } from "../src/hooks/usePlatform.js";
import { PluginSurfaceView } from "../src/plugin-surfaces/PluginSurfaceView.js";
import {
  describePluginSurfaceCapabilities,
  handlePluginSurfaceToolCall,
  PLUGIN_SURFACE_TOOL_REFUSED,
  pluginSurfaceActionRefusal,
  pluginSurfaceHeaderText,
} from "../src/plugin-surfaces/pluginSurfaceBridge.js";
import { describeExtensionRegistrations, describeExtensionRoutes } from "../src/settings/extensionsModel.js";
import { registerBaseWorkspaceServices, useRemoteWorkspaceSessionStore } from "../src/store/remoteWorkspaceSessionStore.js";

/** A plugin surface's bridge, wired as `PluginSurfaceView` wires it. */
function surfaceBridge(capabilities: readonly PluginSurfaceCapability[]) {
  const posted: JsonRpcMessage[] = [];
  const effects: Array<{ storage?: PluginStorageRequest; database?: PluginDatabaseRequest }> = [];
  const ports: McpAppBridgePorts = {
    serverName: "plugin:board@local",
    toolName: "rows",
    hostVersion: "test",
    theme: "light",
    isAppCallableTool: () => true,
    callTool: (name, args) =>
      handlePluginSurfaceToolCall(
        name,
        args,
        async (request) => {
          effects.push({ storage: request });
          return { ok: true as const };
        },
        async (request) => {
          effects.push({ database: request });
          return request.op === "exec" ? { changes: 1, lastInsertRowid: 1 } : { columns: ["title"], rows: [{ title: "A" }], truncated: false };
        },
      ),
    readResource: async (uri) => ({ contents: [{ uri, text: "<p/>" }] }),
    confirmOpenLink: async () => true,
    openLink: () => {},
    suggestMessage: () => {},
    onSizeChanged: () => {},
    log: () => {},
    post: (message) => posted.push(message),
    refuseAction: (action, toolName) => pluginSurfaceActionRefusal(capabilities, action, toolName),
  };
  const bridge = new McpAppBridgeHost(ports, { input: {}, result: null, standalone: true });
  const request = async (id: number, method: string, params: unknown = {}) => {
    await bridge.receive(JSON.stringify({ jsonrpc: "2.0", id, method, params }));
    return posted.find((message) => message.id === id);
  };
  return { request, effects };
}

const resultOf = (message: JsonRpcMessage | undefined): Record<string, unknown> => {
  assert.ok(message && typeof message.result === "object" && message.result !== null, JSON.stringify(message));
  return message.result as Record<string, unknown>;
};

const DB_QUERY = ["tools/call", { name: "orvlet_db_query", arguments: { sql: "SELECT title FROM cards" } }] as const;
const DB_EXEC = ["tools/call", { name: "orvlet_db_exec", arguments: { sql: "INSERT INTO cards VALUES (?)", params: ["A"] } }] as const;
const STORE = ["tools/call", { name: "orvlet_storage_set", arguments: { key: "count", value: 1 } }] as const;

test("a database surface reaches only its database; each capability gates its own names", async () => {
  const databaseOnly = surfaceBridge(["database"]);
  assert.deepEqual(resultOf(await databaseOnly.request(1, "ui/initialize")).hostCapabilities, {
    serverTools: {},
    serverResources: {},
    logging: {},
  });
  assert.deepEqual(resultOf(await databaseOnly.request(2, ...DB_QUERY)).structuredContent, {
    columns: ["title"],
    rows: [{ title: "A" }],
    truncated: false,
  });
  assert.deepEqual(resultOf(await databaseOnly.request(3, ...DB_EXEC)).structuredContent, { changes: 1, lastInsertRowid: 1 });
  assert.deepEqual((await databaseOnly.request(4, ...STORE))?.error, {
    code: MCP_APP_ERRORS.denied,
    message: "The plugin did not declare storage for this surface.",
  });
  // A refused statement and a smuggled plugin id never reach the Host.
  const attach = resultOf(await databaseOnly.request(5, "tools/call", { name: "orvlet_db_exec", arguments: { sql: "ATTACH 'x' AS y" } }));
  assert.equal(attach.isError, true);
  assert.match(JSON.stringify(attach.content), /runs only SELECT/u);
  const smuggled = resultOf(
    await databaseOnly.request(6, "tools/call", { name: "orvlet_db_query", arguments: { sql: "SELECT 1", pluginId: "other@local" } }),
  );
  assert.equal(smuggled.isError, true);
  const shell = resultOf(await databaseOnly.request(7, "tools/call", { name: "Bash", arguments: { command: "id" } }));
  assert.match(JSON.stringify(shell.content), new RegExp(PLUGIN_SURFACE_TOOL_REFUSED));
  assert.deepEqual(databaseOnly.effects, [
    { database: { op: "query", sql: "SELECT title FROM cards" } },
    { database: { op: "exec", sql: "INSERT INTO cards VALUES (?)", params: ["A"] } },
  ]);

  const storageOnly = surfaceBridge(["storage"]);
  assert.deepEqual((await storageOnly.request(1, ...DB_QUERY))?.error, {
    code: MCP_APP_ERRORS.denied,
    message: "The plugin did not declare database for this surface.",
  });
  assert.deepEqual(resultOf(await storageOnly.request(2, ...STORE)).structuredContent, { ok: true });
  assert.deepEqual(storageOnly.effects, [{ storage: { op: "set", key: "count", value: 1 } }]);

  const bare = surfaceBridge([]);
  assert.deepEqual(resultOf(await bare.request(1, "ui/initialize")).hostCapabilities, { serverResources: {}, logging: {} });
  assert.deepEqual((await bare.request(2, ...DB_QUERY))?.error, {
    code: MCP_APP_ERRORS.denied,
    message: "The plugin did not declare storage for this surface.",
  });
  assert.deepEqual(bare.effects, []);

  // Without a database port (an older window) the call is an error, never another plugin's data.
  const noPort = await handlePluginSurfaceToolCall("orvlet_db_query", { sql: "SELECT 1" }, async () => ({ ok: true as const }));
  assert.equal(noPort.isError, true);
  assert.match(JSON.stringify(noPort.content), /not available in this window/u);
});

test("the header says the page keeps its own data with database, with or without storage", () => {
  assert.equal(describePluginSurfaceCapabilities(["database"]), "It can only keep its own data.");
  assert.equal(describePluginSurfaceCapabilities(["storage", "database"]), "It can only keep its own data.");
  assert.equal(
    describePluginSurfaceCapabilities(["storage", "database", "open-links", "suggest-messages"]),
    "It can only keep its own data, ask to open links and suggest messages.",
  );
  assert.equal(
    pluginSurfaceHeaderText("panel", ["database", "open-links"]),
    "Runs in a sandbox without network or file access. It can only keep its own data and ask to open links.",
  );
});

test("Settings → Extensions lists a plugin extension's HTTP routes, never their address or token", () => {
  const base: OrvletExtensionInfo = {
    id: "plugin:board@local:bridge",
    name: "bridge",
    source: "plugin",
    pluginId: "board@local",
    path: "/plugins/board/extensions/bridge.ts",
    status: "loaded",
    enabled: true,
    allowToolInterception: false,
    tools: [],
    commands: [],
    events: [],
    contextProviders: [],
    errors: [],
  };
  assert.equal(describeExtensionRoutes(base), null);
  assert.equal(describeExtensionRegistrations(base), "Registers nothing.");
  const withRoutes = {
    ...base,
    tools: [{ name: "cards", modelName: "ext__bridge__cards", rating: "read" as const, description: "Cards" }],
    routes: [
      { method: "GET" as const, path: "/status" },
      { method: "POST" as const, path: "/notes" },
    ],
  };
  assert.equal(describeExtensionRoutes(withRoutes), "HTTP routes on 127.0.0.1 (token required): GET /status, POST /notes");
  assert.equal(
    describeExtensionRegistrations(withRoutes),
    "Tools: cards (reads) · HTTP routes on 127.0.0.1 (token required): GET /status, POST /notes",
  );
});

type Message = Record<string, unknown> & { id?: unknown; method?: string; result?: unknown; error?: { code: number; message: string } };
type BridgeElement = Element & { send?: (channel: string, json: string) => void };

test("the real plugin panel sends database statements to the Host for the tab's own plugin and surface", async () => {
  const doc = testDom.window.document;
  const flush = async () => {
    for (let index = 0; index < 4; index++) await act(async () => new Promise((resolve) => setTimeout(resolve, 10)));
  };
  const database: unknown[] = [];
  const storage: unknown[] = [];
  const pluginManagementService = {
    listPluginSurfaces: async () => ({
      surfaces: [{ pluginId: "board@local", pluginName: "Board", kind: "panel", id: "rows", title: "Rows", capabilities: ["database"] }],
    }),
    readPluginSurface: async () => ({ html: "<title>Rows</title>", capabilities: ["database"] }),
    pluginStorage: async (params: unknown) => {
      storage.push(params);
      return { ok: true };
    },
    pluginDatabase: async (params: unknown) => {
      database.push(params);
      return { columns: ["title"], rows: [{ title: "Ship row 340" }], truncated: false };
    },
  };
  registerBaseWorkspaceServices({ pluginManagementService } as unknown as IServiceAccessor);
  const platform = {
    artifacts: { mountMcpApp: async () => ({ url: `orvlet-artifact://mcp-${"a".repeat(40)}/${"b".repeat(64)}/index.html` }) },
    openExternal: () => {},
  } as unknown as IPlatformService;
  const sent: Message[] = [];
  const webview = (): BridgeElement | null => {
    const element = doc.querySelector<HTMLElement>('[data-testid="mcp-app-webview"]') as BridgeElement | null;
    if (element && !element.send) {
      element.send = (channel, json) => {
        assert.equal(channel, MCP_APP_BRIDGE_CHANNEL);
        sent.push(JSON.parse(json) as Message);
      };
    }
    return element;
  };
  const pageSends = async (message: Record<string, unknown>) => {
    const element = webview();
    assert.ok(element, "the page is mounted");
    const event = new testDom.window.Event("ipc-message");
    Object.assign(event, { channel: MCP_APP_BRIDGE_CHANNEL, args: [JSON.stringify({ jsonrpc: "2.0", ...message })] });
    await act(async () => {
      element.dispatchEvent(event);
    });
    await flush();
  };
  const reply = (id: number) => sent.find((message) => message.id === id);
  const resultField = (id: number, key: string) => {
    const result = reply(id)?.result;
    assert.ok(result && typeof result === "object", `reply ${id} has a result`);
    return (result as Record<string, unknown>)[key];
  };
  const target: PluginSurfaceArtifactTarget = {
    kind: "plugin-surface",
    pluginId: "board@local",
    pluginName: "Board",
    surfaceKind: "panel",
    surfaceId: "rows",
    title: "Rows",
  };
  const tab = createArtifactSidePaneTab({ taskId: "task-1", workspacePath: "/work", target });
  const root = createRoot(doc.getElementById("root")!);
  try {
    await act(async () =>
      root.render(
        <PlatformProvider platform={platform}>
          <PluginSurfaceView tab={tab} target={target} />
        </PlatformProvider>,
      ),
    );
    await flush();
    assert.match(doc.body.textContent ?? "", /Runs in a sandbox without network or file access\. It can only keep its own data\./u);
    await pageSends({ id: 1, method: "ui/initialize", params: { protocolVersion: "2025-06-18" } });
    assert.deepEqual(resultField(1, "hostCapabilities"), {
      serverTools: {},
      serverResources: {},
      logging: {},
    });
    await pageSends({ id: 2, method: "tools/call", params: { name: "orvlet_db_query", arguments: { sql: "SELECT title FROM cards" } } });
    assert.deepEqual(database, [
      { workspacePath: "/work", pluginId: "board@local", surface: { kind: "panel", id: "rows" }, request: { op: "query", sql: "SELECT title FROM cards" } },
    ]);
    assert.deepEqual(resultField(2, "structuredContent"), {
      columns: ["title"],
      rows: [{ title: "Ship row 340" }],
      truncated: false,
    });
    await pageSends({ id: 3, method: "tools/call", params: { name: "orvlet_storage_set", arguments: { key: "count", value: 1 } } });
    assert.deepEqual(reply(3)?.error, { code: -32006, message: "The plugin did not declare storage for this surface." });
    assert.deepEqual(storage, [], "undeclared storage never reached the Host");
  } finally {
    await act(async () => root.unmount());
    useRemoteWorkspaceSessionStore.setState({ baseServices: null });
  }
});
