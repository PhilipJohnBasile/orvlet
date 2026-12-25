import { ipcRenderer } from "electron";
import { MCP_APP_BRIDGE_CHANNEL, MCP_APP_BRIDGE_MAX_MESSAGE_BYTES } from "@orvlet/shared/artifacts";
import { attachMcpAppDocumentBridge, type McpAppMessageEventLike } from "./mcpAppDocumentBridge.js";

/**
 * MCP App bridge (specs/mcp-apps.md). Main attaches this preload only to MCP App host pages in the
 * artifact partition. It exposes nothing to any page. In its isolated world it binds to the first
 * document's bootstrap `MessagePort` and relays JSON-RPC 2.0 messages between the sandboxed app
 * iframe and the embedding Orvlet renderer, which validates them again and decides everything.
 * Navigated documents, other frames, other shapes, and oversized messages are dropped.
 */

const APP_FRAME_ID = "orvlet-mcp-app";

function appFrame(): HTMLIFrameElement | null {
  const frame = document.getElementById(APP_FRAME_ID);
  return frame instanceof HTMLIFrameElement ? frame : null;
}

function isJsonRpcMessage(value: unknown): value is Record<string, unknown> {
  if (typeof value !== "object" || value === null || Array.isArray(value)) return false;
  return (value as { jsonrpc?: unknown }).jsonrpc === "2.0";
}

function encode(value: unknown): string | null {
  if (!isJsonRpcMessage(value)) return null;
  try {
    const json = JSON.stringify(value);
    return json.length <= MCP_APP_BRIDGE_MAX_MESSAGE_BYTES ? json : null;
  } catch {
    return null;
  }
}

function getBridge(frame: HTMLIFrameElement) {
  return attachMcpAppDocumentBridge(
    frame,
    (data) => {
      const json = encode(data);
      if (json !== null) ipcRenderer.sendToHost(MCP_APP_BRIDGE_CHANNEL, json);
    },
    window.location.origin,
  );
}

window.addEventListener("message", (event) => {
  const frame = appFrame();
  if (!frame) return;
  getBridge(frame).receive(event as unknown as McpAppMessageEventLike);
});

ipcRenderer.on(MCP_APP_BRIDGE_CHANNEL, (_event, json: unknown) => {
  if (typeof json !== "string" || json.length > MCP_APP_BRIDGE_MAX_MESSAGE_BYTES) return;
  let message: unknown;
  try {
    message = JSON.parse(json);
  } catch {
    return;
  }
  if (!isJsonRpcMessage(message)) return;
  const frame = appFrame();
  if (!frame) return;
  getBridge(frame).post(message);
});
