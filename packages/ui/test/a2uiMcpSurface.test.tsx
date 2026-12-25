// A2UI MCP catalog (specs/a2ui-surfaces.md, "MCP catalog", row 1951): surface controls call the source
// server's tools through the task's MCP path, one call per click, bound to the server that produced the
// surface. A fake callMcpAppTool stands in for the CLI; no approval prompt or real server is exercised.
// Run with: cd packages/ui && pnpm exec tsx --test test/a2uiMcpSurface.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { IServiceAccessor } from "@orvlet/services";
import { A2uiSurfaceBlock } from "../src/a2ui/A2uiSurfaceBlock.js";
import type { A2uiMcpBinding } from "../src/a2ui/A2uiParts.js";
import { McpA2uiSurface, readMcpA2uiServer } from "../src/a2ui/McpA2uiSurface.js";
import { ArtifactOpenerProvider } from "../src/artifacts/ArtifactOpenerContext.js";
import { ServiceProvider } from "../src/hooks/useServices.js";
import { TabStoreProvider } from "../src/store/TabStoreProvider.js";
import { InteractiveAnswerStateProvider } from "../src/visualization/InteractiveAnswerState.js";

const MCP = "https://a2ui.org/specification/v1_0/catalogs/mcp/catalog.json";
const BASIC = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
const settle = async () => {
  for (let index = 0; index < 6; index += 1) await act(async () => await new Promise((resolve) => setTimeout(resolve, 5)));
};
const shown = (container: HTMLElement) => container.querySelector("[data-a2ui-surface]")!.textContent!;
const button = (container: HTMLElement, text: string) => {
  const found = [...container.querySelectorAll("button")].find((entry) => entry.textContent?.trim() === text);
  assert.ok(found, `button ${text}`);
  return found as HTMLButtonElement;
};

const call = (name: string, extra: Record<string, unknown> = {}) => ({ call: "callMcpTool", args: { name, ...extra } });
const fromResult = (fn: string, args: Record<string, unknown>) => ({ call: fn, args });
const SEARCH_CALL = call("search", { arguments: { query: { path: "/q" }, limit: 3 } });
const textOf = () => fromResult("jmespath", { value: SEARCH_CALL, expression: "text" });

function surface(catalogId: string, components: unknown[], dataModel: unknown = {}) {
  return [
    { version: "v0.9", createSurface: { surfaceId: "s", catalogId } },
    { version: "v0.9", updateComponents: { surfaceId: "s", components } },
    { version: "v0.9", updateDataModel: { surfaceId: "s", value: dataModel } },
  ];
}

const SEARCH = surface(
  MCP,
  [
    { id: "root", component: "Column", children: ["q", "go", "slow", "other", "list", "id", "first", "clean", "status"] },
    { id: "q", component: "TextField", label: "Query", value: { path: "/q" } },
    { id: "goLabel", component: "Text", text: "Search" },
    {
      id: "go",
      component: "Button",
      child: "goLabel",
      action: {
        functionCall: {
          call: "updateDataModel",
          args: {
            updates: [
              { path: "/names", value: fromResult("jmespath", { value: SEARCH_CALL, expression: "structuredContent.items[*].name" }) },
              { path: "/id", value: fromResult("regexCapture", { value: textOf(), pattern: "id=(\\d+)" }) },
              { path: "/parts", value: fromResult("split", { value: textOf(), delimiter: ";" }) },
              { path: "/clean", value: fromResult("regexReplace", { value: textOf(), pattern: "id=\\d+;", replacement: "" }) },
            ],
          },
        },
      },
    },
    { id: "slowLabel", component: "Text", text: "Fail" },
    { id: "slow", component: "Button", child: "slowLabel", action: { functionCall: call("explode", { targetDataPath: "/raw" }) } },
    { id: "otherLabel", component: "Text", text: "Elsewhere" },
    { id: "other", component: "Button", child: "otherLabel", action: { functionCall: call("search", { server: "other-server" }) } },
    { id: "list", component: "List", children: { componentId: "item", path: "/names" } },
    { id: "item", component: "Text", text: { path: "" } },
    { id: "id", component: "Text", text: { call: "formatString", args: { value: "id=${/id/0} parts=${/parts/1} clean=${/clean}" } } },
    { id: "first", component: "Text", text: { call: "formatString", args: { value: "raw=${/raw/text}" } } },
    { id: "clean", component: "Text", text: { call: "jmespath", args: { value: { path: "/names" }, expression: "length(@)" } } },
    { id: "status", component: "Text", text: "ready" },
  ],
  { q: "tea", names: [] },
);

interface Recorded {
  serverName: string;
  toolName: string;
  arguments: Record<string, unknown>;
  sessionId: string;
}

function fakeAgent(recorded: Recorded[], reply: (tool: string) => Record<string, unknown>) {
  return {
    orvletAgentService: {
      callMcpAppTool: async (params: Recorded) => {
        recorded.push(params);
        const result = reply(params.toolName);
        if (result.reject) throw new Error(String(result.reject));
        return result;
      },
    },
  } as unknown as IServiceAccessor;
}

async function mount(node: React.ReactNode) {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  await act(async () => root.render(node));
  await settle();
  return { container, root };
}

const bound = (calls: Array<[string, Record<string, unknown>]>, serverName = "notes-server", reply?: () => Promise<Record<string, unknown>>): A2uiMcpBinding => ({
  serverName,
  call: async (tool, args) => {
    calls.push([tool, args]);
    return reply ? reply() : { content: [{ type: "text", text: "id=42;tea,coffee" }], structuredContent: { items: [{ name: "tea" }, { name: "coffee" }] } };
  },
});

const block = (source: unknown[], mcp: A2uiMcpBinding | null, stateKey = "k") => (
  <InteractiveAnswerStateProvider scopeKey="owner">
    <A2uiSurfaceBlock source={JSON.stringify(source)} sourceLabel="Notes" stateKey={stateKey} scope={null} mcp={mcp} />
  </InteractiveAnswerStateProvider>
);

test("render calls nothing; one click calls one tool on the bound server and writes through the catalog functions", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const originalFetch = globalThis.fetch;
  const fetches: unknown[] = [];
  globalThis.fetch = (async (...args: unknown[]) => (fetches.push(args), new Response("{}"))) as typeof fetch;
  const { container, root } = await mount(block(SEARCH, bound(calls)));
  try {
    assert.equal(calls.length, 0, "rendering never calls a tool");
    assert.match(shown(container), /Runs search on notes-server when you press it, through this task’s tool approvals\./u);
    await act(async () => button(container, "Search").click());
    await settle();
    assert.deepEqual(calls, [["search", { query: "tea", limit: 3 }]], "exactly one call, with resolved arguments");
    const text = shown(container);
    assert.match(text, /tea.*coffee/su, "jmespath names list");
    assert.match(text, /id=42 parts=tea,coffee clean=tea,coffee/u, "regexCapture, split and regexReplace results");
    assert.match(text, /Ran search on notes-server\. Wrote 4 values\./u);
    await act(async () => button(container, "Search").click());
    await settle();
    assert.equal(calls.length, 2, "a second click is a second request");
    assert.equal(fetches.length, 0);
  } finally {
    globalThis.fetch = originalFetch;
    await act(async () => root.unmount());
  }
});

test("an error result or a rejected call writes nothing and says so; another server is refused with its path", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const failing = bound(calls, "notes-server", async () => ({ content: [{ type: "text", text: "Permission denied" }], isError: true }));
  const { container, root } = await mount(block(SEARCH, failing));
  try {
    await act(async () => button(container, "Fail").click());
    await settle();
    assert.deepEqual(calls, [["explode", {}]]);
    assert.match(shown(container), /explode did not run or reported an error: Permission denied\. Nothing was written\./u);
    assert.doesNotMatch(shown(container), /raw=Permission/u);
    const other = button(container, "Elsewhere");
    assert.equal(other.disabled, true);
    assert.match(shown(container), /Refused: action\.functionCall\.args\.server: tools can only be called on "notes-server", the server that produced this surface/u);
    await act(async () => other.click());
    assert.equal(calls.length, 1, "the refused button calls nothing");
  } finally {
    await act(async () => root.unmount());
  }
  const rejecting = bound(calls, "notes-server", async () => {
    throw new Error("The user denied this tool call");
  });
  const second = await mount(block(SEARCH, rejecting, "k2"));
  try {
    await act(async () => button(second.container, "Fail").click());
    await settle();
    assert.match(shown(second.container), /Not run: The user denied this tool call\. Nothing was written\./u);
  } finally {
    await act(async () => second.root.unmount());
  }
});

test("surfaces without an MCP source or without the mcp catalog refuse tool actions and call nothing", async () => {
  const calls: Array<[string, Record<string, unknown>]> = [];
  const noServer = await mount(block(SEARCH, null));
  try {
    assert.equal(button(noServer.container, "Search").disabled, true);
    assert.match(shown(noServer.container), /Refused: action\.functionCall\.args\.updates\.0\.value\.args\.value: this surface did not come from an MCP server, so it cannot call tools/u);
    await act(async () => button(noServer.container, "Search").click());
    assert.equal(calls.length, 0);
  } finally {
    await act(async () => noServer.root.unmount());
  }
  const basic = SEARCH.map((message) => JSON.parse(JSON.stringify(message).replace(MCP, BASIC)));
  const wrongCatalog = await mount(block(basic, bound(calls), "k3"));
  try {
    assert.equal(button(wrongCatalog.container, "Fail").disabled, true);
    assert.match(shown(wrongCatalog.container), /Refused: action\.functionCall: the surface does not use the mcp catalog/u);
    await act(async () => button(wrongCatalog.container, "Fail").click());
    assert.equal(calls.length, 0);
  } finally {
    await act(async () => wrongCatalog.root.unmount());
  }
});

test("the MCP row binds the real server name (not its label) and calls through callMcpAppTool in its task", async () => {
  const recorded: Recorded[] = [];
  const services = fakeAgent(recorded, () => ({ content: [{ type: "text", text: "id=7;x" }], structuredContent: { items: [{ name: "one" }] } }));
  const raw = { display: { kind: "mcp_tool", serverName: "real-notes", toolName: "make_ui", a2uiMessagesJson: JSON.stringify(SEARCH) } };
  assert.equal(readMcpA2uiServer(raw), "real-notes");
  assert.equal(readMcpA2uiServer({ display: { kind: "bash", serverName: "x" } }), null);
  const { container, root } = await mount(
    <ServiceProvider services={services}>
      <TabStoreProvider>
        <ArtifactOpenerProvider available taskId="task-9" workspacePath="/work/a" onOpen={() => undefined}>
          <InteractiveAnswerStateProvider scopeKey="owner">
            <McpA2uiSurface raw={raw} toolCallId="call-1" serverLabel="Pretty Label" workspacePath="/work/a" finished />
          </InteractiveAnswerStateProvider>
        </ArtifactOpenerProvider>
      </TabStoreProvider>
    </ServiceProvider>,
  );
  try {
    assert.match(container.textContent!, /From Pretty Label/u);
    assert.equal(recorded.length, 0);
    await act(async () => button(container, "Search").click());
    await settle();
    assert.deepEqual(recorded, [{ workspacePath: "/work/a", sessionId: "task-9", serverName: "real-notes", toolName: "search", arguments: { query: "tea", limit: 3 } }]);
    assert.match(shown(container), /Ran search on real-notes\. Wrote 4 values\./u);
  } finally {
    await act(async () => root.unmount());
  }
});
