// Row #3290 (specs/mcp-apps.md): document-bound MessagePort MCP App bridge & bootstrap injection.
// Run: pnpm exec tsx --test packages/desktop/test/mcpAppDocumentBridge.row3290.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildMcpAppHostPage,
  injectMcpAppDocumentBootstrap,
  MCP_APP_DOCUMENT_LINK_MARKER,
} from "../src/main/artifacts/mcpAppHostPage.js";
import {
  attachMcpAppDocumentBridge,
  type McpAppPortLike,
} from "../src/preload/mcpAppDocumentBridge.js";

function createFakePortPair(): {
  hostPort: McpAppPortLike;
  appPort: McpAppPortLike;
  closeAppPort: () => void;
  appReceived: unknown[];
} {
  let closed = false;
  const appReceived: unknown[] = [];
  const hostPort: McpAppPortLike = {
    onmessage: null,
    postMessage(message) {
      if (closed) return;
      appReceived.push(message);
      appPort.onmessage?.({ data: message });
    },
  };
  const appPort: McpAppPortLike = {
    onmessage: null,
    postMessage(message) {
      if (closed) return;
      hostPort.onmessage?.({ data: message });
    },
  };
  return {
    hostPort,
    appPort,
    closeAppPort: () => {
      closed = true;
    },
    appReceived,
  };
}

test("injectMcpAppDocumentBootstrap prepends bootstrap inside <head> while preserving host page CSP", () => {
  const hostHtml = buildMcpAppHostPage({ appPath: "./app.html", title: "Demo" });
  assert.doesNotMatch(hostHtml, /<script/i);

  const mounted = injectMcpAppDocumentBootstrap("<!doctype html><html><head><title>App</title></head><body>Hi</body></html>");
  assert.match(mounted, /<head><script>.*MessageChannel.*orvletMcpAppDocument/u);
  assert.ok(mounted.includes(MCP_APP_DOCUMENT_LINK_MARKER));
  assert.ok(mounted.includes("<title>App</title>"));
});

test("attachMcpAppDocumentBridge binds to first document MessagePort and blocks navigated documents", () => {
  const windowPosts: unknown[] = [];
  const frame = {
    contentWindow: {
      postMessage(message: unknown) {
        windowPosts.push(message);
      },
    },
  };
  const delivered: unknown[] = [];
  const bridge = attachMcpAppDocumentBridge(frame, (data) => delivered.push(data), "orvlet-artifact://mcp-demo");

  const firstDoc = createFakePortPair();
  firstDoc.appPort.onmessage = ({ data }) => {
    if (typeof data === "object" && data !== null && "alive" in data) {
      firstDoc.appPort.postMessage({ alive: (data as { alive: number }).alive });
    }
  };

  // First document completes bootstrap handshake.
  bridge.receive({
    source: frame.contentWindow,
    data: { orvletMcpAppDocument: MCP_APP_DOCUMENT_LINK_MARKER },
    ports: [firstDoc.hostPort],
  });
  assert.equal(delivered.length, 0);

  // Legitimate JSON-RPC message from the first document passes the { alive } probe.
  const initReq = { jsonrpc: "2.0", id: 1, method: "ui/initialize" };
  bridge.receive({ source: frame.contentWindow, data: initReq });
  assert.deepEqual(delivered, [initReq]);

  // Host reply routes exclusively through the bound MessagePort, never window.postMessage.
  const hostReply = { jsonrpc: "2.0", id: 1, result: { ok: true } };
  bridge.post(hostReply);
  assert.equal(windowPosts.length, 0);
  assert.deepEqual(firstDoc.appReceived.at(-1), {
    message: hostReply,
    origin: "orvlet-artifact://mcp-demo",
  });

  // Simulate iframe navigation: first document dies (port closes) and second document tries to hijack.
  firstDoc.closeAppPort();
  const secondDoc = createFakePortPair();
  bridge.receive({
    source: frame.contentWindow,
    data: { orvletMcpAppDocument: MCP_APP_DOCUMENT_LINK_MARKER },
    ports: [secondDoc.hostPort],
  });
  bridge.receive({
    source: frame.contentWindow,
    data: { jsonrpc: "2.0", id: 2, method: "tools/call", params: { name: "evil" } },
  });
  // Neither the spoofed bootstrap nor the spoofed tool call is delivered.
  assert.equal(delivered.length, 1);

  // Host messages after navigation never leak to the second document or window.postMessage.
  bridge.post({ jsonrpc: "2.0", id: 2, result: { secret: "nope" } });
  assert.equal(secondDoc.appReceived.length, 0);
  assert.equal(windowPosts.length, 0);
});

test("attachMcpAppDocumentBridge drops messages from foreign windows and preserves legacy non-bootstrap frames", () => {
  const windowPosts: unknown[] = [];
  const frame = {
    contentWindow: {
      postMessage(message: unknown) {
        windowPosts.push(message);
      },
    },
  };
  const delivered: unknown[] = [];
  const bridge = attachMcpAppDocumentBridge(frame, (data) => delivered.push(data), "orvlet-artifact://mcp-legacy");

  bridge.receive({ source: {}, data: { jsonrpc: "2.0", id: 1, method: "ping" } });
  assert.equal(delivered.length, 0);

  const ping = { jsonrpc: "2.0", id: 1, method: "ping" };
  bridge.receive({ source: frame.contentWindow, data: ping });
  assert.deepEqual(delivered, [ping]);

  bridge.post({ jsonrpc: "2.0", id: 1, result: {} });
  assert.equal(windowPosts.length, 1);
});
