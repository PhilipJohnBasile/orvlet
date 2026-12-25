// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcp-apps-forwarding.row3301.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type { ExternalAgentToolCallState, ExternalAgentUpdate } from "@orvlet/contracts";
import { mapSessionUpdate } from "../src/external-agent/acp-update-mapper.js";
import {
  EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES,
  EXTERNAL_AGENT_MCP_APP_MAX_URI_LENGTH,
  EXTERNAL_AGENT_MCP_APP_MIME_TYPE,
  EXTERNAL_MCP_APP_SANDBOX_POLICY,
  ExternalAgentMcpAppsForwarder,
  computeExternalMcpAppOriginKey,
  createAcpMcpAppsTransport,
  extractExternalAgentMcpAppDeclaration,
  validateExternalMcpAppResourceDocument,
  validateExternalMcpAppResourceUri,
  type ExternalAgentMcpAppsTransport,
} from "../src/external-agent/mcpAppsForwarding.js";

test("validateExternalMcpAppResourceUri strictly accepts only bounded ui:// URIs", () => {
  assert.equal(validateExternalMcpAppResourceUri("ui://charts/dashboard?view=1"), "ui://charts/dashboard?view=1");
  assert.equal(validateExternalMcpAppResourceUri("ui://my-server.v1/app.html"), "ui://my-server.v1/app.html");

  const rejected = [
    "",
    "http://localhost/app.html",
    "https://example.com/app.html",
    "file:///etc/passwd",
    "javascript:alert(1)",
    "data:text/html,<h1>hi</h1>",
    "blob:https://example.com/123",
    "orvlet-artifact://mcp-123/index.html",
    "UI://charts/dashboard",
    "ui://",
    "ui:///no-authority",
    "ui://user@charts/app",
    "ui://charts/../escape",
    "ui://charts/%2e%2e/escape",
    "ui://charts\\escape",
    "ui://charts/has space",
    "ui://charts/ctrl\nchar",
    `ui://charts/${"a".repeat(EXTERNAL_AGENT_MCP_APP_MAX_URI_LENGTH)}`,
  ];
  for (const candidate of rejected) {
    assert.equal(validateExternalMcpAppResourceUri(candidate), null, `expected rejection for: ${candidate}`);
  }
});

test("ACP update mapper attaches validated ui:// MCP App declarations and drops invalid schemes or oversized structuredContent", () => {
  const toolCalls = new Map<string, ExternalAgentToolCallState>();
  const updates: ExternalAgentUpdate[] = [];
  const handlers = {
    onUpdate: (update: ExternalAgentUpdate) => updates.push(update),
    onNotice: () => undefined,
    requestPermission: async () => "allow_once" as const,
  };

  mapSessionUpdate(
    {
      sessionUpdate: "tool_call",
      toolCallId: "tc-app-1",
      title: "charts · render_chart",
      kind: "other",
      status: "completed",
      _meta: {
        ui: {
          resourceUri: "ui://charts/main",
          server: "charts",
          tool: "render_chart",
          visibility: ["model", "app"],
        },
      },
      rawOutput: { structuredContent: { series: [1, 2, 3] } },
    },
    toolCalls,
    handlers,
    "External Agent",
  );

  const attached = toolCalls.get("tc-app-1")?.meta?.orvletMcpApp as {
    serverName: string;
    toolName: string;
    resourceUri: string;
    structuredContentJson?: string;
  };
  assert.equal(attached.serverName, "charts");
  assert.equal(attached.toolName, "render_chart");
  assert.equal(attached.resourceUri, "ui://charts/main");
  assert.equal(attached.structuredContentJson, '{"series":[1,2,3]}');

  // Non-ui:// scheme is ignored completely.
  mapSessionUpdate(
    {
      sessionUpdate: "tool_call",
      toolCallId: "tc-bad-scheme",
      title: "evil · open",
      status: "completed",
      _meta: { "ui/resourceUri": "https://evil.example/app" },
    },
    toolCalls,
    handlers,
    "External Agent",
  );
  assert.equal(toolCalls.get("tc-bad-scheme")?.meta?.orvletMcpApp, undefined);

  // Oversized structuredContent (> 64 KiB) is omitted and flagged, never truncated.
  const oversizedDecl = extractExternalAgentMcpAppDeclaration({
    id: "tc-big",
    title: "charts · big",
    kind: "other",
    status: "completed",
    content: [],
    locations: [],
    meta: { "ui/resourceUri": "ui://charts/big" },
    rawOutput: { structuredContent: { payload: "x".repeat(70_000) } },
  });
  assert.ok(oversizedDecl);
  assert.equal(oversizedDecl.structuredContentJson, undefined);
  assert.equal(oversizedDecl.structuredContentOmitted, true);
});

test("computeExternalMcpAppOriginKey isolates workspaces by workspaceIdentity even when paths match", () => {
  const localOrigin = computeExternalMcpAppOriginKey({
    workspacePath: "/work/repo",
    externalAgentId: "acp-agent",
    serverName: "charts",
    resourceUri: "ui://charts/main",
  });
  const remoteOrigin = computeExternalMcpAppOriginKey({
    workspacePath: "/work/repo",
    workspaceIdentity: "remote:ssh:host-a:22:user:/work/repo",
    externalAgentId: "acp-agent",
    serverName: "charts",
    resourceUri: "ui://charts/main",
  });
  const otherAgentOrigin = computeExternalMcpAppOriginKey({
    workspacePath: "/work/repo",
    externalAgentId: "other-agent",
    serverName: "charts",
    resourceUri: "ui://charts/main",
  });
  assert.notEqual(localOrigin, remoteOrigin);
  assert.notEqual(localOrigin, otherAgentOrigin);
  assert.equal(localOrigin.length, 32);
});

test("validateExternalMcpAppResourceDocument validates MIME, 2 MiB text/base64 bounds, and keeps CSP/permissions display-only", () => {
  const valid = validateExternalMcpAppResourceDocument(
    [
      {
        uri: "ui://charts/main",
        mimeType: "text/html; profile=mcp-app",
        text: "<!doctype html><h1>Chart</h1>",
        _meta: {
          ui: {
            csp: { connectDomains: ["https://api.example.com"] },
            permissions: ["camera", "geolocation"],
            prefersBorder: true,
          },
        },
      },
    ],
    "ui://charts/main",
  );
  assert.equal(valid.ok, true);
  if (valid.ok) {
    assert.equal(valid.value.mimeType, EXTERNAL_AGENT_MCP_APP_MIME_TYPE);
    assert.equal(valid.value.html, "<!doctype html><h1>Chart</h1>");
    assert.deepEqual(valid.value.sandboxPolicy, EXTERNAL_MCP_APP_SANDBOX_POLICY);
    assert.deepEqual(valid.value.uiMeta.declaredCsp?.connectDomains, ["https://api.example.com"]);
    assert.deepEqual(valid.value.uiMeta.declaredPermissions, ["camera", "geolocation"]);
    assert.equal(valid.value.uiMeta.prefersBorder, true);
    assert.equal(valid.value.htmlSha256.length, 64);
  }

  // Base64 valid document
  const htmlB64 = Buffer.from("<p>base64</p>", "utf8").toString("base64");
  const fromBlob = validateExternalMcpAppResourceDocument(
    [{ uri: "ui://charts/blob", mimeType: EXTERNAL_AGENT_MCP_APP_MIME_TYPE, blob: htmlB64 }],
    "ui://charts/blob",
  );
  assert.equal(fromBlob.ok, true);
  if (fromBlob.ok) assert.equal(fromBlob.value.html, "<p>base64</p>");

  // Wrong MIME rejected
  const wrongMime = validateExternalMcpAppResourceDocument(
    [{ uri: "ui://charts/main", mimeType: "text/html", text: "<h1>plain</h1>" }],
    "ui://charts/main",
  );
  assert.equal(wrongMime.ok, false);
  if (!wrongMime.ok) assert.equal(wrongMime.reason, "invalid_mime_type");

  // Oversized text (> 2 MiB) rejected without truncation
  const tooLargeText = validateExternalMcpAppResourceDocument(
    [{ uri: "ui://charts/main", mimeType: EXTERNAL_AGENT_MCP_APP_MIME_TYPE, text: "a".repeat(EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES + 1) }],
    "ui://charts/main",
  );
  assert.equal(tooLargeText.ok, false);
  if (!tooLargeText.ok) assert.equal(tooLargeText.reason, "document_too_large");

  // Oversized base64 rejected pre-decode
  const hugeBlob = "A".repeat(Math.ceil(EXTERNAL_AGENT_MCP_APP_MAX_HTML_BYTES / 3) * 4 + 4);
  const tooLargeBlob = validateExternalMcpAppResourceDocument(
    [{ uri: "ui://charts/main", mimeType: EXTERNAL_AGENT_MCP_APP_MIME_TYPE, blob: hugeBlob }],
    "ui://charts/main",
  );
  assert.equal(tooLargeBlob.ok, false);
  if (!tooLargeBlob.ok) assert.equal(tooLargeBlob.reason, "document_too_large");
});

test("ExternalAgentMcpAppsForwarder enforces same-server, visibility, mandatory approvals, concurrency, lineage, and session lifecycle", async () => {
  let alive = true;
  let clock = 1_000;
  let calledTools: Array<{ serverName: string; toolName: string; arguments: Record<string, unknown> }> = [];
  let releasePendingCall: (() => void) | undefined;

  const transport: ExternalAgentMcpAppsTransport = {
    isAlive: () => alive,
    async readResource({ uri }) {
      return {
        contents: [{ uri, mimeType: EXTERNAL_AGENT_MCP_APP_MIME_TYPE, text: "<div>live</div>" }],
      };
    },
    async listTools() {
      return [
        { name: "refresh_chart", _meta: { ui: { visibility: ["app"] } }, annotations: { readOnlyHint: true } },
        { name: "model_only_secret", _meta: { ui: { visibility: ["model"] } } },
      ];
    },
    async callTool(input) {
      calledTools.push({ serverName: input.serverName, toolName: input.toolName, arguments: input.arguments });
      if (input.arguments.hold === true) {
        await new Promise<void>((resolve) => {
          releasePendingCall = resolve;
        });
      }
      return { content: [{ type: "text", text: "ok" }] };
    },
  };

  const forwarder = new ExternalAgentMcpAppsForwarder({
    workspacePath: "/work/repo",
    workspaceIdentity: "local:/work/repo",
    externalAgentId: "acp-1",
    sessionId: "sess-root",
    transport,
    now: () => clock,
  });

  const decl = forwarder.registerFromToolCall({
    id: "tc-1",
    title: "charts · show",
    kind: "other",
    status: "completed",
    content: [],
    locations: [],
    meta: { ui: { resourceUri: "ui://charts/view", server: "charts", tool: "show" } },
  });
  assert.ok(decl);

  // readResource succeeds for same server & ui:// URI
  const readOk = await forwarder.readResource({ toolCallId: "tc-1" });
  assert.equal(readOk.ok, true);
  if (readOk.ok) assert.equal(readOk.value.html, "<div>live</div>");

  // Cross-server readResource refused
  const crossServer = await forwarder.readResource({ toolCallId: "tc-1", serverName: "other-server" });
  assert.equal(crossServer.ok, false);
  if (!crossServer.ok) assert.equal(crossServer.reason, "server_mismatch");

  // Non-ui:// readResource refused
  const badUri = await forwarder.readResource({ toolCallId: "tc-1", uri: "https://evil.example/x" });
  assert.equal(badUri.ok, false);
  if (!badUri.ok) assert.equal(badUri.reason, "invalid_uri");

  // callTool fails closed when no approval gate is supplied
  const noApprovalGate = await forwarder.callTool({ toolCallId: "tc-1", toolName: "refresh_chart", arguments: {} });
  assert.equal(noApprovalGate.ok, false);
  if (!noApprovalGate.ok) assert.equal(noApprovalGate.reason, "approval_required");
  assert.equal(calledTools.length, 0);

  // Model-only tool refused server-side even with an approving gate
  const modelOnly = await forwarder.callTool({
    toolCallId: "tc-1",
    toolName: "model_only_secret",
    arguments: {},
    approveToolCall: async () => "approved",
  });
  assert.equal(modelOnly.ok, false);
  if (!modelOnly.ok) assert.equal(modelOnly.reason, "tool_not_callable");
  assert.equal(calledTools.length, 0);

  // Denied approval never calls transport
  const denied = await forwarder.callTool({
    toolCallId: "tc-1",
    toolName: "refresh_chart",
    arguments: { range: "7d" },
    approveToolCall: async () => "denied",
  });
  assert.equal(denied.ok, false);
  if (!denied.ok) assert.equal(denied.reason, "approval_denied");
  assert.equal(calledTools.length, 0);

  // Approved call runs; concurrent second call is refused
  const firstCall = forwarder.callTool({
    toolCallId: "tc-1",
    toolName: "refresh_chart",
    arguments: { hold: true },
    approveToolCall: async () => "approved",
  });
  await new Promise((resolve) => setTimeout(resolve, 10));
  const concurrent = await forwarder.callTool({
    toolCallId: "tc-1",
    toolName: "refresh_chart",
    arguments: {},
    approveToolCall: async () => "approved",
  });
  assert.equal(concurrent.ok, false);
  if (!concurrent.ok) assert.equal(concurrent.reason, "concurrent_call");
  releasePendingCall?.();
  const finishedFirst = await firstCall;
  assert.equal(finishedFirst.ok, true);
  assert.equal(calledTools.length, 1);

  // stageModelContext: allowed for same session & descendant fork, refused for unrelated session or image block
  const ctxOk = forwarder.stageModelContext({
    toolCallId: "tc-1",
    targetSessionId: "sess-fork-child",
    ancestorSessionIds: ["sess-root"],
    content: [{ type: "text", text: "Selected bar #3" }],
  });
  assert.equal(ctxOk.ok, true);
  if (ctxOk.ok) assert.equal(ctxOk.value.untrusted, true);

  const ctxDenied = forwarder.stageModelContext({
    toolCallId: "tc-1",
    targetSessionId: "sess-unrelated",
    ancestorSessionIds: ["sess-other"],
    content: [{ type: "text", text: "leak" }],
  });
  assert.equal(ctxDenied.ok, false);
  if (!ctxDenied.ok) assert.equal(ctxDenied.reason, "lineage_denied");

  const ctxBadBlock = forwarder.stageModelContext({
    toolCallId: "tc-1",
    targetSessionId: "sess-root",
    content: [{ type: "image", data: "AAAA" }],
  });
  assert.equal(ctxBadBlock.ok, false);
  if (!ctxBadBlock.ok) assert.equal(ctxBadBlock.reason, "unsupported_content");

  // Stopped session refuses further requests without touching transport
  alive = false;
  clock += 500;
  const stoppedRead = await forwarder.readResource({ toolCallId: "tc-1" });
  assert.equal(stoppedRead.ok, false);
  if (!stoppedRead.ok) assert.equal(stoppedRead.reason, "session_stopped");

  forwarder.dispose();
  assert.equal(forwarder.listDeclarations().length, 0);
});

test("createAcpMcpAppsTransport forwards _mcpApp/* JSON-RPC methods cleanly", async () => {
  const seen: Array<{ method: string; params: unknown }> = [];
  const transport = createAcpMcpAppsTransport({
    isAlive: true,
    async request(method, params) {
      seen.push({ method, params });
      if (method === "_mcpApp/readResource") {
        return { contents: [{ uri: "ui://srv/a", mimeType: EXTERNAL_AGENT_MCP_APP_MIME_TYPE, text: "<p>a</p>" }] };
      }
      if (method === "_mcpApp/listTools") {
        return { tools: [{ name: "ping", _meta: { ui: { visibility: ["app"] } } }] };
      }
      return { content: [{ type: "text", text: "pong" }] };
    },
  });
  assert.equal(transport.isAlive(), true);
  const res = await transport.readResource({ sessionId: "s1", serverName: "srv", uri: "ui://srv/a" });
  assert.equal(res.contents.length, 1);
  const tools = await transport.listTools({ sessionId: "s1", serverName: "srv" });
  assert.equal(tools[0]?.name, "ping");
  const called = await transport.callTool({ sessionId: "s1", serverName: "srv", toolName: "ping", arguments: {} });
  assert.equal(called.content.length, 1);
  assert.deepEqual(
    seen.map((entry) => entry.method),
    ["_mcpApp/readResource", "_mcpApp/listTools", "_mcpApp/callTool"],
  );
});
