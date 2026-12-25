#!/usr/bin/env node
// Original stdio MCP fixture for A2UI surfaces (specs/a2ui-surfaces.md). Written from scratch against
// the public MCP protocol and the A2UI v0.9 message format (https://a2ui.org/); it imports nothing
// from Orvlet and contains no third-party A2UI code. Tools:
//   order_form  — one surface with text, inputs bound to the data model, a template list, a check and
//                 an event action ("place_order").
//   mixed_surface — an unsupported component, a remote image, a second catalog and a v0.8 message.
// Each call is appended to A2UI_FIXTURE_CALL_LOG when set, so a run can prove that rendering and
// pressing buttons make no further tool call.
import { appendFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const CATALOG = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
const v = "v0.9";
const log = process.env.A2UI_FIXTURE_CALL_LOG;

export const ORDER_FORM_MESSAGES = [
  { version: v, createSurface: { surfaceId: "order", catalogId: CATALOG, sendDataModel: true } },
  {
    version: v,
    updateComponents: {
      surfaceId: "order",
      components: [
        { id: "root", component: "Column", children: ["title", "intro", "name", "size", "extras", "qty", "date", "lines", "divider", "total", "buy"] },
        { id: "title", component: "Text", text: "Coffee order", variant: "h2" },
        { id: "intro", component: "Text", text: { call: "formatString", args: { value: "Hello ${/customer/name}, pick your drink." } }, variant: "caption" },
        { id: "name", component: "TextField", label: "Your name", value: { path: "/customer/name" }, checks: [{ condition: { call: "required", args: { value: { path: "/customer/name" } } }, message: "A name is required" }] },
        { id: "size", component: "ChoicePicker", label: "Size", options: [{ label: "Small", value: "s" }, { label: "Medium", value: "m" }, { label: "Large", value: "l" }], value: { path: "/order/size" } },
        { id: "extras", component: "CheckBox", label: "Oat milk", value: { path: "/order/oat" } },
        { id: "qty", component: "Slider", label: "Cups", min: 1, max: 6, value: { path: "/order/qty" } },
        { id: "date", component: "DateTimeInput", label: "Pick-up day", enableDate: true, value: { path: "/order/day" } },
        { id: "lines", component: "List", children: { componentId: "line", path: "/menu" } },
        { id: "line", component: "Row", children: ["lineName", "linePrice"], justify: "spaceBetween" },
        { id: "lineName", component: "Text", text: { path: "name" } },
        { id: "linePrice", component: "Text", text: { call: "formatCurrency", args: { value: { path: "price" }, currency: "USD" } } },
        { id: "divider", component: "Divider" },
        { id: "total", component: "Text", text: { call: "pluralize", args: { value: { path: "/order/qty" }, one: "One cup", other: "Several cups" } } },
        { id: "buyLabel", component: "Text", text: "Place order" },
        {
          id: "buy",
          component: "Button",
          variant: "primary",
          child: "buyLabel",
          action: { event: { name: "place_order", context: { customer: { path: "/customer/name" }, size: { path: "/order/size" }, cups: { path: "/order/qty" } } } },
          checks: [{ condition: { call: "required", args: { value: { path: "/customer/name" } } }, message: "Enter your name to order" }],
        },
      ],
    },
  },
  {
    version: v,
    updateDataModel: {
      surfaceId: "order",
      value: {
        customer: { name: "", secret: "A2UI_FIXTURE_UNFORWARDED_VALUE" },
        order: { size: ["m"], oat: false, qty: 2, day: "2026-10-21" },
        menu: [
          { name: "Espresso", price: 2.5 },
          { name: "Flat white", price: 3.75 },
        ],
      },
    },
  },
];

export const MCP_ACTION_MESSAGES = [
  { version: v, createSurface: { surfaceId: "mcp", catalogId: "urn:orvlet:a2ui:catalog:mcp:v1", sendDataModel: true } },
  {
    version: v,
    updateComponents: {
      surfaceId: "mcp",
      components: [
        { id: "root", component: "Column", children: ["title", "intro", "run", "deny", "result", "status"] },
        { id: "title", component: "Text", text: "MCP action", variant: "h2" },
        { id: "intro", component: "Text", text: "Run one tool on this surface's own server." },
        { id: "runLabel", component: "Text", text: "Run echo" },
        {
          id: "run",
          component: "Button",
          variant: "primary",
          child: "runLabel",
          action: {
            functionCall: {
              call: "callMcpTool",
              args: { name: "echo_ping", arguments: { message: "hello from the surface" }, targetDataPath: "/result" },
            },
          },
        },
        { id: "denyLabel", component: "Text", text: "Run echo again" },
        {
          id: "deny",
          component: "Button",
          child: "denyLabel",
          action: {
            functionCall: {
              call: "callMcpTool",
              args: { name: "echo_ping", arguments: { message: "second call" }, targetDataPath: "/result" },
            },
          },
        },
        { id: "result", component: "Text", text: { call: "formatString", args: { value: "Result: ${/result/text}" } } },
        { id: "status", component: "Text", text: "ready", variant: "caption" },
      ],
    },
  },
  { version: v, updateDataModel: { surfaceId: "mcp", value: { result: { text: "not run" } } } },
];

export const MIXED_MESSAGES = [
  { version: "v0.8", surfaceUpdate: { surfaceId: "legacy", components: [] } },
  { version: v, createSurface: { surfaceId: "mixed", catalogId: CATALOG } },
  {
    version: v,
    updateComponents: {
      surfaceId: "mixed",
      components: [
        { id: "root", component: "Column", children: ["video", "photo", "missing"] },
        { id: "video", component: "Video", url: "https://example.com/clip.mp4" },
        { id: "photo", component: "Image", url: "https://images.example.com/tracker.png", description: "Shop front" },
      ],
    },
  },
  { version: v, createSurface: { surfaceId: "foreign", catalogId: "https://example.com/custom-catalog.json" } },
];

const tools = [
  { name: "order_form", description: "Shows an A2UI coffee order surface", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "mixed_surface", description: "Shows an A2UI surface with unsupported parts", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "mcp_action_surface", description: "Shows an A2UI surface whose button calls this server's echo_ping tool", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "echo_ping", description: "Returns the message it was given", inputSchema: { type: "object", properties: { message: { type: "string" } }, required: ["message"], additionalProperties: false } },
];

const resource = (name, messages, mimeType) => ({
  type: "resource",
  resource: { uri: `a2ui://fixture/${name}`, mimeType, text: JSON.stringify(messages) },
});

async function main() {
  const server = new Server({ name: "a2ui-fixture", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (log) await appendFile(log, `${JSON.stringify({ tool: params.name, at: Date.now() })}\n`);
    if (params.name === "order_form")
      return { content: [{ type: "text", text: "Order surface ready." }, resource("order", ORDER_FORM_MESSAGES, "application/json+a2ui")] };
    if (params.name === "mixed_surface")
      return { content: [{ type: "text", text: "Mixed surface ready." }, resource("mixed", MIXED_MESSAGES, "application/a2ui+json")] };
    if (params.name === "mcp_action_surface")
      return { content: [{ type: "text", text: "MCP action surface ready." }, resource("mcp", MCP_ACTION_MESSAGES, "application/json+a2ui")] };
    if (params.name === "echo_ping")
      return { content: [{ type: "text", text: `echo: ${String(params.arguments?.message ?? "")}` }] };
    throw new Error("Unknown fixture tool.");
  });
  await server.connect(new StdioServerTransport());
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
