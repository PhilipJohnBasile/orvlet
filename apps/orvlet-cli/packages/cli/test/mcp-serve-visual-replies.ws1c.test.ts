// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// WS-1C (specs/visual-replies.md): MCP server tools `html_preview` and `html_render` — XOR
// validation, fail-closed `path` refusal for external MCP clients, `vh`/root `height:100%` guards,
// PNG multimodal output for `html_preview`, and bridge forwarding.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import { after, before, test } from "node:test";
import { Client, ReadBuffer, serializeMessage, type JSONRPCMessage, type Transport } from "@modelcontextprotocol/client";
import type { McpBridgeClientInfo, McpBridgeMethod, McpBridgeParams, McpBridgeResult } from "@orvlet/shared/mcp-bridge";
import { createOrvletMcpServer } from "../src/mcp-serve/server.js";

class PairTransport implements Transport {
  onclose?: () => void;
  onerror?: (error: Error) => void;
  onmessage?: (message: JSONRPCMessage) => void;
  private readonly buffer = new ReadBuffer();
  constructor(
    private readonly input: PassThrough,
    private readonly output: PassThrough,
  ) {}
  async start(): Promise<void> {
    this.input.on("data", (chunk: Buffer) => {
      this.buffer.append(chunk);
      for (;;) {
        const message = this.buffer.readMessage();
        if (!message) break;
        this.onmessage?.(message);
      }
    });
  }
  async send(message: JSONRPCMessage): Promise<void> {
    this.output.write(serializeMessage(message));
  }
  async close(): Promise<void> {
    this.output.end();
    this.onclose?.();
  }
}

const SAMPLE_PNG_B64 =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

const seenBridgeCalls: Array<{ method: string; params: unknown }> = [];
let client: Client;
let closePair: () => Promise<void>;

before(async () => {
  const clientToServer = new PassThrough();
  const serverToClient = new PassThrough();
  const bridge = async <M extends McpBridgeMethod>(
    method: M,
    params: McpBridgeParams<M>,
    _client: McpBridgeClientInfo,
  ): Promise<McpBridgeResult<M>> => {
    seenBridgeCalls.push({ method, params });
    if (method === "capabilities") {
      return { knowledgeSearch: false } as McpBridgeResult<M>;
    }
    if (method === "visualReply.preview") {
      const input = params as McpBridgeParams<"visualReply.preview">;
      return {
        width: input.width,
        appearance: input.appearance,
        contentHeight: 412,
        capturedHeight: 412,
        screenshotPngBase64: SAMPLE_PNG_B64,
        consoleMessages: [{ level: "log", text: "chart ready" }],
        missingImages: [],
      } as McpBridgeResult<M>;
    }
    if (method === "visualReply.render") {
      const input = params as McpBridgeParams<"visualReply.render">;
      return {
        status: "published",
        title: input.title,
        html: input.html,
        bytes: Buffer.byteLength(input.html, "utf8"),
        embeddedImages: 0,
        skippedImages: [],
        missingImages: [],
        ...(input.height !== undefined ? { height: input.height } : {}),
        placement: input.placement ?? "inline",
      } as McpBridgeResult<M>;
    }
    throw new Error(`Unexpected bridge method: ${method}`);
  };

  const server = createOrvletMcpServer({ bridge, version: "test" });
  const serverTransport = new PairTransport(clientToServer, serverToClient);
  const clientTransport = new PairTransport(serverToClient, clientToServer);
  await server.connect(serverTransport);
  client = new Client({ name: "Visual Reply MCP Test", version: "1.0.0" }, { versionNegotiation: { mode: "legacy" } });
  await client.connect(clientTransport);
  closePair = async () => {
    await client.close();
    await server.close();
  };
});

after(async () => {
  await closePair();
});

test("tools/list exposes html_preview and html_render", async () => {
  const { tools } = await client.listTools();
  const names = tools.map((tool) => tool.name);
  assert.ok(names.includes("html_preview"));
  assert.ok(names.includes("html_render"));
});

test("html_preview and html_render enforce html/path XOR, refuse path fail-closed, and reject vh/root-100%", async () => {
  seenBridgeCalls.length = 0;

  const both = await client.callTool({
    name: "html_preview",
    arguments: { html: "<p>hi</p>", path: "/tmp/page.html" },
  });
  assert.equal(both.isError, true);
  assert.match(String((both.content as Array<{ text?: string }>)[0]?.text), /not both/iu);

  const neither = await client.callTool({ name: "html_preview", arguments: {} });
  assert.equal(neither.isError, true);
  assert.match(String((neither.content as Array<{ text?: string }>)[0]?.text), /either html or path/iu);

  const pathPreview = await client.callTool({
    name: "html_preview",
    arguments: { path: "/tmp/page.html" },
  });
  assert.equal(pathPreview.isError, true);
  assert.match(String((pathPreview.content as Array<{ text?: string }>)[0]?.text), /full-access/iu);

  const pathRender = await client.callTool({
    name: "html_render",
    arguments: { title: "Chart", path: "/tmp/page.html" },
  });
  assert.equal(pathRender.isError, true);
  assert.match(String((pathRender.content as Array<{ text?: string }>)[0]?.text), /full-access/iu);

  const vhPreview = await client.callTool({
    name: "html_preview",
    arguments: { html: "<style>div{height:100vh}</style><div>bad</div>" },
  });
  assert.equal(vhPreview.isError, true);
  assert.match(String((vhPreview.content as Array<{ text?: string }>)[0]?.text), /viewport height/iu);

  const rootPctRender = await client.callTool({
    name: "html_render",
    arguments: { title: "Bad", html: "<style>html, body { height: 100%; }</style><div>bad</div>" },
  });
  assert.equal(rootPctRender.isError, true);
  assert.match(String((rootPctRender.content as Array<{ text?: string }>)[0]?.text), /100% height/iu);

  assert.equal(seenBridgeCalls.length, 0, "none of the rejected requests may reach the bridge");
});

test("html_preview returns PNG image + diagnostics and html_render publishes inline with height", async () => {
  seenBridgeCalls.length = 0;

  const preview = await client.callTool({
    name: "html_preview",
    arguments: {
      html: "<!doctype html><html><body><div>Revenue chart</div></body></html>",
      width: 640,
      appearance: "light",
    },
  });
  assert.notEqual(preview.isError, true);
  const content = preview.content as Array<{ type: string; text?: string; mimeType?: string; data?: string }>;
  assert.equal(content[0]?.type, "text");
  assert.equal(content[1]?.type, "image");
  assert.equal(content[1]?.mimeType, "image/png");
  assert.equal(content[1]?.data, SAMPLE_PNG_B64);
  const parsedSummary = JSON.parse(content[0]!.text!) as { contentHeight: number; consoleMessages: Array<{ level: string; text: string }> };
  assert.equal(parsedSummary.contentHeight, 412);
  assert.deepEqual(parsedSummary.consoleMessages, [{ level: "log", text: "chart ready" }]);

  const rendered = await client.callTool({
    name: "html_render",
    arguments: {
      title: "Revenue chart",
      html: "<!doctype html><html><body><div>Revenue chart</div></body></html>",
      height: 412,
    },
  });
  assert.notEqual(rendered.isError, true);
  const renderedJson = JSON.parse((rendered.content as Array<{ text: string }>)[0]!.text) as {
    status: string;
    placement: string;
    height: number;
  };
  assert.equal(renderedJson.status, "published");
  assert.equal(renderedJson.placement, "inline");
  assert.equal(renderedJson.height, 412);
  assert.deepEqual(
    seenBridgeCalls.map((entry) => entry.method),
    ["visualReply.preview", "visualReply.render"],
  );
});
