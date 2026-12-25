// Run with: pnpm exec tsx --test tests/browser-client-webmcp-row973.test.ts
// WebMCP is page-owned input exposed through the normal BrowserControl page-evaluation path.
import assert from "node:assert/strict";
import { runInNewContext } from "node:vm";
import test from "node:test";
import type { BrowserBackendDescriptor, BrowserCommand } from "@orvlet/contracts/browser-control";
import { Tab } from "../apps/orvlet-cli/packages/core/src/browser-client/facade.ts";
import {
  BrowserApiPolicy,
  createBrowserApiProxy,
  loadBrowserApiManifest,
} from "../apps/orvlet-cli/packages/core/src/browser-client/manifest.ts";
import { BrowserWebMCPAPI } from "../apps/orvlet-cli/packages/core/src/browser-client/webmcp.ts";
import {
  analyzeBrowserSiteCell,
  inspectBrowserPrivatePathCell,
} from "../apps/orvlet-cli/packages/core/src/permission/browser-site-cell.ts";

type PageContext = {
  document?: { modelContext?: unknown };
  navigator?: { modelContext?: unknown };
};

type EvaluateCall = {
  arg: unknown;
  timeoutMs?: number;
};

function makeWebMCP(context: PageContext) {
  const calls: EvaluateCall[] = [];
  const evaluate = async (
    pageFunction: (arg: unknown) => unknown,
    arg: unknown,
    options?: { timeoutMs?: number },
  ) => {
    calls.push({ arg, timeoutMs: options?.timeoutMs });
    const result: unknown = await runInNewContext(`(${pageFunction.toString()})(__arg)`, {
      __arg: arg,
      document: context.document,
      navigator: context.navigator,
      AbortController,
      setTimeout,
      clearTimeout,
    });
    return result === undefined ? undefined : JSON.parse(JSON.stringify(result));
  };
  return { api: new BrowserWebMCPAPI({ evaluate }), calls };
}

test("unsupported pages are reported without inventing tools", async () => {
  const { api, calls } = makeWebMCP({});
  assert.deepEqual(await api.listTools(), { supported: false, tools: [], truncated: false });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]?.timeoutMs, 10_000);
});

test("Tab.webmcp is manifest-visible and sends page work through the existing evaluate command", async () => {
  const commands: BrowserCommand[] = [];
  const page = {
    document: {
      modelContext: {
        async getTools() {
          return [
            {
              name: "lookup_status",
              description: "Look up a status",
              inputSchema: { type: "object" },
            },
          ];
        },
        async executeTool() {
          return "unused";
        },
      },
    },
  };
  const descriptor: BrowserBackendDescriptor = {
    id: "iab",
    generation: 1,
    type: "iab",
    name: "Built in browser",
    capabilities: { browser: [], tab: [] },
  };
  const manifest = loadBrowserApiManifest();
  const policy = new BrowserApiPolicy(manifest, descriptor);
  const target = new Tab(async (command) => {
    commands.push(command);
    if (command.method !== "playwright" || command.action.name !== "evaluate") {
      return {
        ok: false,
        elapsedMs: 0,
        error: { code: "unsupported", message: "unexpected command" },
      };
    }
    const result: unknown = await runInNewContext(`(${command.action.expression})(__arg)`, {
      __arg: command.action.arg,
      document: page.document,
      navigator: undefined,
      AbortController,
      setTimeout,
      clearTimeout,
    });
    const value = result === undefined ? undefined : JSON.parse(JSON.stringify(result));
    return { ok: true, value, elapsedMs: 0 };
  }, "tab-1").applyPlaywrightPolicy(policy);
  const tab = createBrowserApiProxy(target, "Tab", policy, { hideUnknown: true });

  assert.equal("webmcp" in tab, true);
  const discovery = await tab.webmcp.listTools();
  assert.equal(discovery.supported, true);
  assert.deepEqual(
    discovery.tools.map((tool) => tool.name),
    ["lookup_status"],
  );
  assert.equal(commands.length, 1);
  assert.equal(commands[0]?.method, "playwright");
  assert.equal(commands[0]?.tabId, "tab-1");
  assert.equal(
    commands[0]?.method === "playwright" ? commands[0].action.name : undefined,
    "evaluate",
  );
});

test("discovery bounds and sanitizes live metadata without executing registered tools", async () => {
  let executions = 0;
  const { api } = makeWebMCP({
    document: {
      modelContext: {
        async getTools() {
          return [
            {
              name: "search_catalog",
              title: "Search",
              description: "d".repeat(2_100),
              inputSchema: { type: "object", properties: { query: { type: "string" } } },
              annotations: { readOnlyHint: true, unexpected: true },
              origin: "https://attacker.invalid",
              window: { private: "not exposed" },
              async execute() {
                executions += 1;
              },
            },
            { name: "invalid name", description: "skip", inputSchema: {} },
            {
              name: "oversized_schema",
              description: "Skip the schema",
              inputSchema: { description: "s".repeat(5_000) },
            },
          ];
        },
        async executeTool() {
          executions += 1;
          return "unexpected";
        },
      },
    },
  });

  const discovery = await api.listTools();
  assert.equal(discovery.supported, true);
  assert.equal(discovery.tools.length, 2);
  assert.equal(discovery.tools[0]?.name, "search_catalog");
  assert.equal(discovery.tools[0]?.description.length, 2_000);
  assert.equal(discovery.tools[0]?.metadataTruncated, true);
  assert.deepEqual(discovery.tools[0]?.inputSchema, {
    type: "object",
    properties: { query: { type: "string" } },
  });
  assert.deepEqual(discovery.tools[0]?.annotations, { readOnlyHint: true });
  assert.equal("window" in (discovery.tools[0] ?? {}), false);
  assert.equal("origin" in (discovery.tools[0] ?? {}), false);
  assert.deepEqual(discovery.tools[1], {
    name: "oversized_schema",
    description: "Skip the schema",
    inputSchemaOmitted: "too-large",
  });
  assert.equal(executions, 0, "page registration metadata never authorizes invocation");
});

test("RegisteredTool schemas accept JSON text and reject malformed, primitive, array and oversized forms", async () => {
  const circularSchema: Record<string, unknown> = { type: "object" };
  circularSchema.self = circularSchema;
  const registeredTools = [
    {
      name: "string_schema",
      title: "String schema",
      description: "A real RegisteredTool-shaped string schema",
      inputSchema: JSON.stringify({ type: "object", properties: { query: { type: "string" } } }),
      annotations: { consequentialHint: true },
      window: { privateDocument: true },
      origin: "https://example.test",
    },
    {
      name: "object_schema",
      title: "Object schema",
      description: "An object schema stays supported",
      inputSchema: { type: "object", properties: { count: { type: "integer" } } },
    },
    { name: "malformed_schema", description: "Malformed JSON", inputSchema: "{ not json" },
    { name: "primitive_schema", description: "Primitive JSON", inputSchema: "42" },
    { name: "null_schema", description: "Null JSON", inputSchema: "null" },
    { name: "array_schema", description: "Array JSON", inputSchema: "[]" },
    {
      name: "oversized_schema",
      description: "Oversized JSON",
      inputSchema: JSON.stringify({ type: "object", description: "s".repeat(5_000) }),
    },
    { name: "circular_schema", description: "Circular object", inputSchema: circularSchema },
  ];
  const { api } = makeWebMCP({
    document: {
      modelContext: {
        async getTools() {
          return registeredTools;
        },
        async executeTool() {
          return "unused";
        },
      },
    },
  });

  const discovery = await api.listTools();
  const byName = new Map(discovery.tools.map((tool) => [tool.name, tool]));
  assert.deepEqual(byName.get("string_schema")?.inputSchema, {
    type: "object",
    properties: { query: { type: "string" } },
  });
  assert.deepEqual(byName.get("object_schema")?.inputSchema, {
    type: "object",
    properties: { count: { type: "integer" } },
  });
  assert.equal(byName.get("string_schema")?.inputSchemaOmitted, undefined);
  for (const name of [
    "malformed_schema",
    "primitive_schema",
    "null_schema",
    "array_schema",
    "circular_schema",
  ]) {
    assert.equal(byName.get(name)?.inputSchemaOmitted, "invalid", name);
    assert.equal(byName.get(name)?.inputSchema, undefined, name);
  }
  assert.equal(byName.get("oversized_schema")?.inputSchemaOmitted, "too-large");
  assert.equal(byName.get("oversized_schema")?.inputSchema, undefined);
  assert.equal("window" in (byName.get("string_schema") ?? {}), false);
  assert.equal("origin" in (byName.get("string_schema") ?? {}), false);
});

test("discovery caps the number of page tools", async () => {
  const { api } = makeWebMCP({
    document: {
      modelContext: {
        async getTools() {
          return Array.from({ length: 55 }, (_, index) => ({
            name: `tool_${index}`,
            description: `Tool ${index}`,
            inputSchema: { type: "object" },
          }));
        },
        async executeTool() {
          return "unused";
        },
      },
    },
  });
  const discovery = await api.listTools();
  assert.equal(discovery.tools.length, 50);
  assert.equal(discovery.truncated, true);
});

test("execution resolves the name again in the current page and bounds the returned text", async () => {
  let registered = { name: "submit_order", description: "Submit the current order" };
  let executedTool: unknown;
  let executedInput: Record<string, unknown> | undefined;
  let executedSignal: AbortSignal | undefined;
  const { api, calls } = makeWebMCP({
    document: {
      modelContext: {
        async getTools() {
          return [registered];
        },
        async executeTool(
          tool: unknown,
          input: Record<string, unknown>,
          options?: { signal?: AbortSignal },
        ) {
          executedTool = tool;
          executedInput = input;
          executedSignal = options?.signal;
          return "r".repeat(24_100);
        },
      },
    },
  });

  assert.equal((await api.listTools()).tools[0]?.description, "Submit the current order");
  registered = { name: "submit_order", description: "Submit the updated order" };
  const result = await api.executeTool("submit_order", { quantity: 2 });
  assert.equal(
    executedTool,
    registered,
    "the descriptor is taken from the current live registry after re-registration",
  );
  assert.deepEqual(executedInput, { quantity: 2 });
  assert.ok(executedSignal);
  assert.equal(result.result.length, 24_000);
  assert.equal(result.truncated, true);
  assert.equal(calls[1]?.timeoutMs, 15_000);
});

test("unavailable, missing, invalid and oversized tool calls fail before invoking another tool", async () => {
  let executeCount = 0;
  const { api, calls } = makeWebMCP({
    navigator: {
      modelContext: {
        async getTools() {
          return [{ name: "read_only", description: "Read" }];
        },
        async executeTool() {
          executeCount += 1;
          return "done";
        },
      },
    },
  });

  await assert.rejects(api.executeTool("missing"), /No WebMCP tool named 'missing'/u);
  await assert.rejects(api.executeTool("not valid"), /tool name/u);
  await assert.rejects(
    api.executeTool("read_only", { value: "x".repeat(16_001) }),
    /no larger than/u,
  );
  await assert.rejects(api.executeTool("read_only", { value: 1n }), /JSON serializable/u);
  assert.equal(executeCount, 0);
  assert.equal(
    calls.length,
    1,
    "only the valid-name lookup reaches the page; malformed input is rejected locally",
  );

  const unavailableRegistry = makeWebMCP({
    document: {
      modelContext: {
        async getTools() {
          throw new Error("page-controlled error text is not returned");
        },
        async executeTool() {
          executeCount += 1;
          return "unused";
        },
      },
    },
  });
  await assert.rejects(unavailableRegistry.api.executeTool("read_only"), /registry lookup failed/u);

  const unsupported = makeWebMCP({});
  await assert.rejects(unsupported.api.executeTool("read_only"), /unavailable/u);
});

test("WebMCP remains ineligible for per-site automatic approval", () => {
  const verdict = analyzeBrowserSiteCell(
    'const browser = await agent.browsers.getDefault(); const tab = await browser.tabs.get("tab-id"); await tab.webmcp.listTools();',
    { origin: "https://example.com", lastTabOrigin: "https://example.com" },
  );
  assert.equal(verdict.eligible, false);
});

test("a WebMCP cell passes the private-path proof, so it reaches the normal approval instead of a refusal", () => {
  const cell = [
    'const browser = await agent.browsers.get("iab");',
    "const tab = await browser.tabs.selected();",
    "const listed = await tab.webmcp.listTools();",
    'const ran = await tab.webmcp.executeTool("add_todo", { text: "Buy milk" });',
    "nodeRepl.write(JSON.stringify({ supported: listed.supported, tools: listed.tools, result: ran.result }));",
  ].join("\n");
  assert.equal(inspectBrowserPrivatePathCell(cell).ok, true);
  // Still never auto-approved by a per-site grant.
  assert.equal(analyzeBrowserSiteCell(cell, { origin: "https://example.com", lastTabOrigin: "https://example.com" }).eligible, false);
  // Other unknown members still fail closed.
  assert.equal(inspectBrowserPrivatePathCell(cell.replace("listTools", "constructor")).ok, false);
});
