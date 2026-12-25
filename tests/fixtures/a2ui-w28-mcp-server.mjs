#!/usr/bin/env node
// Original stdio MCP fixture for the w28 real-app A2UI rows: tool-card primitives (row 1950) and the
// v1.0/v0.8 wire dialects (row 1958). Written from scratch against the public MCP protocol and the
// public A2UI message shapes; it imports nothing from Orvlet.
import { appendFile } from "node:fs/promises";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const V09 = "v0.9";
const V09_CATALOG = "https://a2ui.org/specification/v0_9/catalogs/basic/catalog.json";
const V10_CATALOG = "https://a2ui.org/specification/v1_0/catalogs/basic/catalog.json";
const V08_CATALOG = "https://a2ui.org/specification/v0_8/standard_catalog_definition.json";
const log = process.env.A2UI_FIXTURE_CALL_LOG;
const DOT =
  "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==";

export const TOOL_CARD_MESSAGES = [
  { version: V09, createSurface: { surfaceId: "cards", catalogId: V09_CATALOG, sendDataModel: true } },
  {
    version: V09,
    updateComponents: {
      surfaceId: "cards",
      components: [
        {
          id: "root",
          component: "Column",
          children: [
            "title",
            "intro",
            "ready",
            "note",
            "accordion",
            "carousel",
            "dot",
            "table",
            "badTag",
            "badAccordion",
            "badImage",
          ],
        },
        { id: "title", component: "Text", text: "Field kit", variant: "h2" },
        { id: "intro", component: "Text", text: "Every control below is native or Radix and works from the keyboard.", variant: "caption" },
        { id: "ready", component: "Tag", text: "Ready", tone: "success" },
        { id: "note", component: "Callout", title: "Heads up", text: "Edits stay in this view.", tone: "warning" },
        {
          id: "accordion",
          component: "Accordion",
          items: [
            { title: "First section", child: "accText1" },
            { title: "Second section", child: "accText2" },
          ],
        },
        { id: "accText1", component: "Text", text: "First section body" },
        { id: "accText2", component: "Text", text: "Second section body" },
        {
          id: "carousel",
          component: "Carousel",
          accessibility: { label: "Field kit slides" },
          slides: [{ child: "slideA" }, { child: "slideB" }],
        },
        { id: "slideA", component: "Text", text: "Slide alpha" },
        { id: "slideB", component: "Text", text: "Slide beta" },
        { id: "dot", component: "ToolImage", url: DOT, description: "One pixel dot" },
        {
          id: "table",
          component: "DataTable",
          accessibility: { label: "Records" },
          rows: { path: "/records" },
          columns: [
            { key: "name", title: "Name", editable: true },
            { key: "score", title: "Score", editable: true },
            { key: "active", title: "Active", editable: true },
          ],
        },
        { id: "badTag", component: "Tag", text: "Bad tone", tone: "purple" },
        { id: "badAccordion", component: "Accordion", items: [{ child: "accText1" }] },
        { id: "badImage", component: "ToolImage", url: "https://example.com/track.png", description: "Remote" },
      ],
    },
  },
  {
    version: V09,
    updateDataModel: {
      surfaceId: "cards",
      value: {
        records: [
          { name: "Alpha", score: 1, active: true },
          { name: "Beta", score: 2, active: false },
        ],
      },
    },
  },
];

export const V1_MESSAGES = [
  {
    version: "v1.0",
    createSurface: {
      surfaceId: "v1form",
      catalogId: V10_CATALOG,
      sendDataModel: true,
      components: [
        { id: "root", component: "Column", children: ["title", "tag", "greeting", "name", "kept", "list", "extra", "foreignComp", "ask"] },
        { id: "title", component: "Text", text: "v1 surface", variant: "h2" },
        { id: "tag", component: "Tag", text: { "@call": "formatString", args: { value: "literal @@kept" } }, tone: "info" },
        { id: "greeting", component: "Text", text: { "@call": "formatString", args: { value: "Hello ${/person/name}" } } },
        { id: "kept", component: "Text", text: { "@call": "formatString", args: { value: "kept ${/escaped/@@kept}" } } },
        { id: "name", component: "TextField", label: "Name", value: { "@path": "/person/name" } },
        { id: "list", component: "List", children: { componentId: "item", path: "/rows" } },
        { id: "item", component: "Text", text: "Row item" },
        {
          id: "ask",
          component: "Button",
          child: "title",
          action: { event: { name: "v1_asked", context: { who: { "@path": "/person/name" }, "@@literal": "kept" } } },
        },
      ],
      dataModel: { person: { name: "Ada" }, rows: ["one", "two"], escaped: { "@@kept": "yes" } },
    },
  },
  {
    version: "v1.0",
    updateComponents: {
      surfaceId: "v1form",
      components: [
        { id: "extra", component: "Text", text: "Updated in place", catalogId: V10_CATALOG },
        { id: "foreignComp", component: "Text", text: "not drawn", catalogId: "https://example.com/foreign-catalog.json" },
      ],
    },
  },
  { version: "v1.0", updateDataModel: { surfaceId: "v1form", path: "/person/name", value: "Grace" } },
  { version: "v1.0", updateComponents: { surfaceId: "v1form", components: [{ component: "Text", text: "missing id" }] } },
  {
    version: "v1.0",
    callRendererFunction: {
      surfaceId: "v1form",
      functionCallId: "fn-1",
      callFunction: { "@call": "formatString", catalogId: V10_CATALOG, args: { value: "local ${/person/name}" } },
    },
  },
  {
    version: "v1.0",
    callRendererFunction: {
      surfaceId: "v1form",
      functionCallId: "fn-2",
      callFunction: { "@call": "openUrl", catalogId: V10_CATALOG, args: { value: "https://example.com" } },
    },
  },
  { version: "v1.0", createSurface: { surfaceId: "v1second", catalogId: V10_CATALOG, components: [{ id: "root", component: "Text", text: "Second v1 surface" }] } },
  { version: "v1.0", deleteSurface: { surfaceId: "v1second" } },
];

export const V08_MESSAGES = [
  {
    surfaceUpdate: {
      surfaceId: "legacy",
      components: [
        {
          id: "root",
          component: { Column: { children: { explicitList: ["title", "name", "size", "go"] } } },
        },
        { id: "title", component: { Text: { text: { literalString: "v0.8 surface" }, usageHint: "h2" } } },
        { id: "name", component: { TextField: { label: { literalString: "Your name" }, text: { path: "/person/name" }, textFieldType: "shortText" } } },
        {
          id: "size",
          component: {
            MultipleChoice: {
              selections: { path: "/order/size" },
              maxAllowedSelections: 1,
              options: [
                { label: { literalString: "Small" }, value: "s" },
                { label: { literalString: "Large" }, value: "l" },
              ],
            },
          },
        },
        {
          id: "go",
          component: {
            Button: {
              child: "goLabel",
              primary: true,
              action: { name: "v08_asked", context: [{ key: "who", value: { path: "/person/name" } }] },
            },
          },
        },
        { id: "goLabel", component: { Text: { text: { literalString: "Ask" } } } },
      ],
    },
  },
  {
    dataModelUpdate: {
      surfaceId: "legacy",
      contents: [
        { key: "person", valueMap: [{ key: "name", valueString: "Ada" }] },
        { key: "order", valueMap: [{ key: "size", valueString: "s" }] },
      ],
    },
  },
  { beginRendering: { surfaceId: "legacy", root: "root", catalogId: V08_CATALOG } },
];

const tools = [
  { name: "tool_card_primitives", description: "Shows the row 1950 tool-card primitives", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "v1_messages", description: "Shows A2UI v1.0 messages", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
  { name: "v08_messages", description: "Shows A2UI v0.8 messages", inputSchema: { type: "object", properties: {}, additionalProperties: false } },
];

const resource = (name, messages) => ({
  type: "resource",
  resource: { uri: `a2ui://w28/${name}`, mimeType: "application/json+a2ui", text: JSON.stringify(messages) },
});

async function main() {
  const server = new Server({ name: "a2ui-w28", version: "1.0.0" }, { capabilities: { tools: {} } });
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools }));
  server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (log) await appendFile(log, `${JSON.stringify({ tool: params.name, at: Date.now() })}\n`);
    if (params.name === "tool_card_primitives")
      return { content: [{ type: "text", text: "Field kit ready." }, resource("cards", TOOL_CARD_MESSAGES)] };
    if (params.name === "v1_messages")
      return { content: [{ type: "text", text: "v1 messages ready." }, resource("v1", V1_MESSAGES)] };
    if (params.name === "v08_messages")
      return { content: [{ type: "text", text: "v0.8 messages ready." }, resource("v08", V08_MESSAGES)] };
    throw new Error("Unknown fixture tool.");
  });
  await server.connect(new StdioServerTransport());
}

if (import.meta.url === `file://${process.argv[1]}`) await main();
