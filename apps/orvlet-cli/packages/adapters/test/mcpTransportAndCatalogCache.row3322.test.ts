// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3322 verification suite: MCP Streamable HTTP recovery, 3-strike network failure breaker,
// builtin stdio bounded auto-restart & catalog retention, cross-session stdio tool-catalog cache,
// async background startup, WaitForMcpServers, late-binding 10s shared budget, and dynamic MCP
// config reload preserving project-mcp-gate folder trust and stdio sandboxing.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/mcpTransportAndCatalogCache.row3322.test.ts

import assert from "node:assert/strict";
import { chmod, mkdir, mkdtemp, readFile, rm, utimes, writeFile } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { ProtocolError, SdkError, SdkErrorCode, SdkHttpError } from "@modelcontextprotocol/client";
import type {
  McpConnectionSnapshot,
  McpPort,
  McpServerConfig,
  McpServerStatus,
  McpStdioServerConfig,
  McpToolDescriptor,
} from "@orvlet/contracts";
import { FOLDER_TRUST_PATH_SEGMENTS, folderTrustKey } from "@orvlet/shared/folder-trust";
import { PROJECT_MCP_APPROVALS_PATH_SEGMENTS } from "@orvlet/shared/project-mcp-approval";
import {
  MCP_BUILTIN_RESTART_LIMIT,
  classifyTransportError,
  computeStdioToolCatalogKeyAsync,
  countNetworkFailures,
  createInMemoryMcpToolCatalog,
  createMcpAdapter,
  createMcpConnectionPool,
  isBuiltinStdioServer,
  isRetryableCallError,
  shouldRetainCatalogOnFailure,
  type PooledMcpPort,
} from "../src/mcp/index.js";
import {
  WAIT_FOR_MCP_SERVERS_TOOL_NAME,
  classifyMcpServerStatus,
  createWaitForMcpServersToolEntry,
  formatWaitForMcpServersModelContent,
  parseWaitForMcpServersInput,
  safeParseWaitForMcpServersOutput,
} from "../../core/src/tool/handlers/wait-for-mcp-servers.js";
import {
  createReplyLateBindingWaitBudget,
  createRuntimeMcpServerWaitPort,
  parseMcpToolServerName,
  reconcileRuntimeMcpConfig,
  startMcpBackgroundStartup,
  waitForLateBindingMcpTool,
} from "../../core/src/runtime/methods/mcp.js";
import { ToolRegistryImpl } from "../../core/src/tool/registry.js";
import type { AgentRuntimeInternal } from "../../core/src/runtime/internal.js";
import { createDynamicMcpConfigSource } from "../../bootstrap/src/app/dynamic-mcp-config.js";
import { projectMcpFingerprint } from "../../bootstrap/src/app/project-mcp-gate.js";

async function readBody(request: IncomingMessage): Promise<string> {
  let body = "";
  for await (const chunk of request) body += String(chunk);
  return body;
}

async function waitForCondition(
  predicate: () => Promise<boolean> | boolean,
  timeoutMs = 5_000,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolvePromise) => setTimeout(resolvePromise, 20));
  }
  throw new Error(`Condition not met within ${timeoutMs}ms`);
}

function makeFakeToolDescriptor(
  serverName: string,
  toolName: string,
  description = "Sample tool",
): McpToolDescriptor {
  return {
    serverName,
    toolName,
    name: `mcp__${serverName}__${toolName}`,
    description,
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
  };
}

function makeFakeRuntime(input: {
  mcpPort: McpPort;
  servers: Record<string, McpServerConfig>;
  mcpEnabled?: boolean;
  withToolSearch?: boolean;
  taskDisabledMcpServers?: Iterable<string>;
}): AgentRuntimeInternal {
  const registry = new ToolRegistryImpl();
  if (input.withToolSearch) {
    registry.register({
      capability: "Search tools",
      metadata: {
        name: "ToolSearch",
        description: "Search deferred tools",
        readOnly: true,
        destructive: false,
        concurrentSafe: true,
        timeoutMs: 5_000,
        maxOutputBytes: 4_000,
        sideEffectScope: "none",
        riskLevel: "low",
        needsApproval: false,
      },
      handler: async () => ({ matches: [] }),
      inputSchema: { type: "object" },
      permission: {
        permission: "toolSearch",
        reason: "test",
        riskLevel: "low",
        sideEffectScope: "none",
        needsApproval: false,
        patternSources: ["toolName"],
        alwaysAllowPatternSources: ["toolName"],
        denyPriority: "beforeAsk",
      },
      resultBudget: {
        maxInlineBytes: 4_000,
        maxModelBytes: 4_000,
        strategy: "truncate",
        preview: { maxBytes: 4_000, direction: "head" },
      },
      timeout: { kind: "timed", defaultMs: 5_000, maxMs: 5_000, allowCallOverride: false },
      cancellation: { supported: true, cleanup: "none", userVisibleMessage: "cancelled" },
      trace: { required: false, propagateToAdapters: false, recordInput: "none", recordOutput: "none" },
    });
  }

  let cacheInvalidations = 0;
  const runtime = {
    mcpPort: input.mcpPort,
    mcpInitialized: false,
    mcpToolsRegistered: false,
    mcpStartupPromise: undefined as Promise<McpConnectionSnapshot> | undefined,
    mcpFullStartupPromise: undefined as Promise<McpConnectionSnapshot> | undefined,
    mcpChannelUnsubscribe: undefined,
    shuttingDown: false,
    shutdownSignal: new AbortController().signal,
    workingDirectory: process.cwd(),
    registry,
    taskDisabledMcpServers: new Set(input.taskDisabledMcpServers ?? []),
    rootTraceContext: { traceId: "trace-1", spanId: "span-1" },
    config: {
      mcp: {
        enabled: input.mcpEnabled ?? true,
        servers: { ...input.servers },
      },
    },
    currentAiAgent: undefined,
    trackResidencyBlockingWork<T>(work: Promise<T>): Promise<T> {
      return work;
    },
    invalidateToolCache() {
      cacheInvalidations += 1;
    },
    enqueueBackgroundTaskNotification() {},
    startMcpStartup(traceContext: { traceId: string; spanId: string }) {
      if (runtime.mcpInitialized) return runtime.mcpStartupPromise;
      runtime.mcpInitialized = true;
      const promise = input.mcpPort.connectConfiguredServers(runtime.config.mcp.servers, {
        trace: traceContext,
        workingDirectory: runtime.workingDirectory,
      });
      runtime.mcpStartupPromise = promise;
      runtime.mcpFullStartupPromise = promise;
      return promise;
    },
    getCacheInvalidations: () => cacheInvalidations,
  };
  return runtime as unknown as AgentRuntimeInternal;
}

test("transport-errors: classifyTransportError and isRetryableCallError enforce exact HTTP/SSE/stdio boundaries", () => {
  const get405 = new SdkHttpError(
    SdkErrorCode.ClientHttpFailedToOpenStream,
    "Failed to open SSE stream: Method Not Allowed",
    { status: 405, statusText: "Method Not Allowed" },
  );
  const get404 = new SdkHttpError(
    SdkErrorCode.ClientHttpFailedToOpenStream,
    "Failed to open SSE stream: Not Found",
    { status: 404, statusText: "Not Found" },
  );
  assert.equal(classifyTransportError(get405, { sessionId: "s1" }), "stream_open_failed");
  assert.equal(classifyTransportError(get404, { sessionId: undefined }), "stream_open_failed");

  const post404 = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Not found", {
    status: 404,
    statusText: "Not Found",
    text: "Session not found",
  });
  assert.equal(classifyTransportError(post404, { sessionId: "s1" }), "session_expired");
  assert.equal(classifyTransportError(post404, { sessionId: undefined }), "other");

  for (const body of [
    "Server not initialized",
    "No valid session ID",
    "Mcp-Session-Id header is required",
  ]) {
    const post400 = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, `Error POSTing: ${body}`, {
      status: 400,
      statusText: "Bad Request",
      text: body,
    });
    assert.equal(classifyTransportError(post400, { sessionId: undefined }), "session_expired");
    assert.equal(isRetryableCallError(post400, { type: "http", hadSessionId: false }), true);
    assert.equal(isRetryableCallError(post400, { type: "sse", hadSessionId: true }), false);
    assert.equal(isRetryableCallError(post400, { type: "stdio", hadSessionId: true }), false);
  }

  const bad400 = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Bad request", {
    status: 400,
    statusText: "Bad Request",
    text: "Invalid JSON payload",
  });
  const post500 = new SdkHttpError(SdkErrorCode.ClientHttpNotImplemented, "Internal error", {
    status: 500,
    statusText: "Internal Server Error",
    text: "boom",
  });
  assert.equal(classifyTransportError(bad400, { sessionId: "s1" }), "other");
  assert.equal(isRetryableCallError(bad400, { type: "http", hadSessionId: true }), false);
  assert.equal(isRetryableCallError(post500, { type: "http", hadSessionId: true }), false);
  assert.equal(isRetryableCallError(post404, { type: "http", hadSessionId: true }), true);
  assert.equal(isRetryableCallError(post404, { type: "http", hadSessionId: false }), false);

  const sdkClosed = new SdkError(SdkErrorCode.ConnectionClosed, "Connection closed");
  const protocolClosed = new ProtocolError(-32000, "Connection closed");
  const protocolNotConnected = new ProtocolError(-32000, "Not connected");
  assert.equal(isRetryableCallError(sdkClosed, { type: "http", hadSessionId: false }), true);
  assert.equal(isRetryableCallError(protocolClosed, { type: "http", hadSessionId: false }), true);
  assert.equal(isRetryableCallError(protocolNotConnected, { type: "http", hadSessionId: true }), false);
  assert.equal(isRetryableCallError(sdkClosed, { type: "stdio", hadSessionId: false }), false);
});

test("transport-errors: countNetworkFailures trips after 3 consecutive network errors across fetch and SSE streams", async () => {
  let exhausted = 0;
  let step = 0;
  const netError = () => Object.assign(new Error("socket reset"), { code: "ECONNRESET" });
  const abortError = () => Object.assign(new Error("aborted"), { name: "AbortError" });

  const wrapped = countNetworkFailures(
    (async () => {
      step += 1;
      if (step === 1 || step === 2) throw netError();
      if (step === 3) throw abortError();
      if (step === 4) return new Response("ok", { status: 200 });
      if (step === 5 || step === 6) throw netError();
      if (step === 7) {
        // SSE stream that throws a network error mid-read (3rd consecutive failure).
        return new Response(
          new ReadableStream<Uint8Array>({
            pull(controller) {
              controller.error(netError());
            },
          }),
          { status: 200, headers: { "content-type": "text/event-stream" } },
        );
      }
      throw netError();
    }) as typeof globalThis.fetch,
    () => {
      exhausted += 1;
    },
    3,
  );

  // 2 network errors + 1 abort + 1 HTTP response (resets counter) => not exhausted.
  await assert.rejects(() => wrapped("http://127.0.0.1/mcp"), /socket reset/u);
  await assert.rejects(() => wrapped("http://127.0.0.1/mcp"), /socket reset/u);
  await assert.rejects(() => wrapped("http://127.0.0.1/mcp"), /aborted/u);
  const ok = await wrapped("http://127.0.0.1/mcp");
  assert.equal(ok.status, 200);
  assert.equal(exhausted, 0);

  // 2 network errors, then an SSE response (which resets counter to 0 on headers), then 3 stream/fetch errors.
  await assert.rejects(() => wrapped("http://127.0.0.1/mcp"), /socket reset/u);
  await assert.rejects(() => wrapped("http://127.0.0.1/mcp"), /socket reset/u);
  const sse = await wrapped("http://127.0.0.1/mcp");
  assert.equal(exhausted, 0);
  const reader = sse.body!.getReader();
  await assert.rejects(() => reader.read(), /socket reset/u); // strike 1 (stream error)
  assert.equal(exhausted, 0);
  await assert.rejects(() => wrapped("http://127.0.0.1/mcp"), /socket reset/u); // strike 2
  assert.equal(exhausted, 0);
  await assert.rejects(() => wrapped("http://127.0.0.1/mcp"), /socket reset/u); // strike 3
  assert.equal(exhausted, 1);
});

test("Streamable HTTP loopback: ignores GET 405, transparently reconnects once on POST 404/400 expiry, never retries HTTP 500", async () => {
  let mode: "expire-404" | "expire-400" | "fail-500" | "protocol-error" = "expire-404";
  let sessionCounter = 0;
  let activeSession = "";
  let toolCallsSeen = 0;
  let getRequestsSeen = 0;

  const server: Server = createServer(async (request, response) => {
    if (request.method === "GET") {
      getRequestsSeen += 1;
      response.writeHead(405).end();
      return;
    }
    if (request.method === "DELETE") {
      response.writeHead(200).end();
      return;
    }
    const raw = await readBody(request);
    const message = JSON.parse(raw) as {
      id?: number;
      method: string;
      params?: { protocolVersion?: string; name?: string };
    };
    if (message.method === "initialize") {
      sessionCounter += 1;
      activeSession = `sess-${sessionCounter}`;
      response.writeHead(200, {
        "content-type": "application/json",
        "mcp-session-id": activeSession,
      });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            protocolVersion: message.params?.protocolVersion ?? "2025-03-26",
            capabilities: { tools: {} },
            serverInfo: { name: "loopback-http", version: "1.0.0" },
          },
        }),
      );
      return;
    }
    if (message.method === "notifications/initialized") {
      response.writeHead(202).end();
      return;
    }
    if (message.method === "tools/list") {
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: {
            tools: [{ name: "echo", description: "Echo input", inputSchema: { type: "object" } }],
          },
        }),
      );
      return;
    }
    if (message.method === "tools/call") {
      toolCallsSeen += 1;
      const seenSession = request.headers["mcp-session-id"];
      if (mode === "expire-404" && seenSession === "sess-1") {
        response.writeHead(404, { "content-type": "text/plain" });
        response.end("Session expired");
        return;
      }
      if (mode === "expire-400" && seenSession === "sess-2") {
        response.writeHead(400, { "content-type": "text/plain" });
        response.end("No valid session ID");
        return;
      }
      if (mode === "fail-500") {
        response.writeHead(500, { "content-type": "text/plain" });
        response.end("Internal server failure");
        return;
      }
      if (mode === "protocol-error") {
        response.writeHead(200, { "content-type": "application/json" });
        response.end(JSON.stringify({
          jsonrpc: "2.0", id: message.id, error: { code: -32000, message: "Not connected" },
        }));
        return;
      }
      response.writeHead(200, { "content-type": "application/json" });
      response.end(
        JSON.stringify({
          jsonrpc: "2.0",
          id: message.id,
          result: { content: [{ type: "text", text: `ok:${String(seenSession)}` }] },
        }),
      );
      return;
    }
    response.writeHead(200, { "content-type": "application/json" });
    response.end(JSON.stringify({ jsonrpc: "2.0", id: message.id, result: {} }));
  });

  await new Promise<void>((resolvePromise) => server.listen(0, "127.0.0.1", () => resolvePromise()));
  const adapter = createMcpAdapter({ clientVersion: "test" });
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
  const config: McpServerConfig = { type: "http", url, protocolVersion: "legacy" };

  try {
    const initial = await adapter.connectServer("remote", config);
    assert.equal(initial.status, "connected");
    assert.ok(getRequestsSeen >= 0);

    // 1. POST 404 with established sessionId -> transparent single reconnect to sess-2 and retry.
    const first = await adapter.callTool({ serverName: "remote", toolName: "echo", arguments: {} });
    assert.deepEqual(first.content, [{ type: "text", text: "ok:sess-2" }]);
    assert.equal(sessionCounter, 2);

    // 2. POST 400 with "No valid session ID" -> transparent single reconnect to sess-3 and retry.
    mode = "expire-400";
    const second = await adapter.callTool({ serverName: "remote", toolName: "echo", arguments: {} });
    assert.deepEqual(second.content, [{ type: "text", text: "ok:sess-3" }]);
    assert.equal(sessionCounter, 3);

    // 3. POST 500 -> non-retryable; must fail without reconnecting or retrying.
    mode = "fail-500";
    const before500Calls = toolCallsSeen;
    await assert.rejects(
      () => adapter.callTool({ serverName: "remote", toolName: "echo", arguments: {} }),
      /500|Internal server failure|Error POSTing/u,
    );
    assert.equal(toolCallsSeen - before500Calls, 1, "HTTP 500 must never be retried");
    assert.equal(sessionCounter, 3, "HTTP 500 must not trigger reconnect");

    mode = "protocol-error";
    const beforeProtocolError = toolCallsSeen;
    await assert.rejects(
      () => adapter.callTool({ serverName: "remote", toolName: "echo", arguments: {} }),
      /Not connected/u,
    );
    assert.equal(toolCallsSeen - beforeProtocolError, 1, "Never replay an HTTP peer's RPC error");
    assert.equal(sessionCounter, 3, "Keep the session after an application error");
  } finally {
    await adapter.close();
    server.close();
  }
});

test("builtin stdio server: auto-restarts up to 5 times in 10 minutes then retains catalog on 6th unexpected exit", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-builtin-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const startsFile = join(dir, "starts.log");
  const scriptPath = join(dir, "server.mjs");
  await writeFile(
    scriptPath,
    `import { appendFileSync } from "node:fs";
import readline from "node:readline";
appendFileSync(${JSON.stringify(startsFile)}, "start\\n");
const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on("line", (line) => {
  if (!line.trim()) return;
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        protocolVersion: msg.params?.protocolVersion ?? "2025-03-26",
        capabilities: { tools: {} },
        serverInfo: { name: "builtin-fixture", version: "1.0.0" },
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/list") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: {
        tools: [
          { name: "ping", description: "Ping", inputSchema: { type: "object" } },
          { name: "crash_after_reply", description: "Crash", inputSchema: { type: "object" } },
        ],
      },
    }) + "\\n");
    return;
  }
  if (msg.method === "tools/call") {
    process.stdout.write(JSON.stringify({
      jsonrpc: "2.0",
      id: msg.id,
      result: { content: [{ type: "text", text: "ok" }] },
    }) + "\\n");
    if (msg.params?.name === "crash_after_reply") {
      setTimeout(() => process.exit(1), 15);
    }
    return;
  }
  if (msg.id !== undefined) {
    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");
  }
});
`,
  );

  // Unit checks for catalog retention rules.
  const builtinCfg: McpStdioServerConfig = {
    type: "stdio",
    command: process.execPath,
    args: [scriptPath],
    protocolVersion: "legacy",
    source: { kind: "builtin" },
  };
  const regularCfg: McpStdioServerConfig = {
    type: "stdio",
    command: process.execPath,
    args: [scriptPath],
    protocolVersion: "legacy",
  };
  assert.equal(isBuiltinStdioServer(builtinCfg, "helper"), true);
  assert.equal(isBuiltinStdioServer(regularCfg, "node_repl"), true);
  assert.equal(isBuiltinStdioServer(regularCfg, "custom"), false);
  assert.equal(
    shouldRetainCatalogOnFailure(
      { type: "http", source: undefined },
      { status: "failed", failureKind: "oauth_authorization_failed" },
    ),
    true,
  );
  assert.equal(
    shouldRetainCatalogOnFailure(builtinCfg, { status: "failed", failureKind: "unexpected_disconnect" }),
    true,
  );
  assert.equal(
    shouldRetainCatalogOnFailure(regularCfg, { status: "failed", failureKind: "unexpected_disconnect" }, "custom"),
    false,
  );

  const adapter = createMcpAdapter({ clientVersion: "test" }) as PooledMcpPort;
  try {
    assert.equal((await adapter.connectServer("builtin_srv", builtinCfg)).status, "connected");

    // Trigger MCP_BUILTIN_RESTART_LIMIT (5) crashes -> each must automatically restart.
    for (let crash = 1; crash <= MCP_BUILTIN_RESTART_LIMIT; crash++) {
      await adapter.callTool({ serverName: "builtin_srv", toolName: "crash_after_reply", arguments: {} });
      await waitForCondition(async () => {
        const starts = (await readFile(startsFile, "utf8")).trim().split("\n").length;
        const status = (await adapter.status()).builtin_srv?.status;
        return starts === crash + 1 && status === "connected";
      });
    }

    // 6th crash inside window exhausts automatic restarts -> transitions to failed while RETAINING tools.
    await adapter.callTool({ serverName: "builtin_srv", toolName: "crash_after_reply", arguments: {} });
    await waitForCondition(async () => (await adapter.status()).builtin_srv?.status === "failed");
    const failedStatus = (await adapter.status()).builtin_srv;
    assert.equal(failedStatus?.failureKind, "unexpected_disconnect");
    assert.equal(failedStatus?.toolCount, 2);
    const snap = adapter.getToolSnapshot?.().builtin_srv;
    assert.equal(snap?.tools?.length, 2, "exhausted builtin stdio retains its last known tool catalog");

    // Non-builtin stdio server transitions to disconnected without auto-restart.
    assert.equal((await adapter.connectServer("regular_srv", regularCfg)).status, "connected");
    const startsBeforeRegularCrash = (await readFile(startsFile, "utf8")).trim().split("\n").length;
    await adapter.callTool({ serverName: "regular_srv", toolName: "crash_after_reply", arguments: {} });
    await waitForCondition(async () => (await adapter.status()).regular_srv?.status === "disconnected");
    const startsAfterRegularCrash = (await readFile(startsFile, "utf8")).trim().split("\n").length;
    assert.equal(startsAfterRegularCrash, startsBeforeRegularCrash, "non-builtin stdio must not auto-restart");
  } finally {
    await adapter.close();
  }
});

test("tool-catalog-cache: SHA-256 fingerprint invalidates on binary mtime/size, sandbox, env; respects TTL, LRU, caps, and pool connecting state", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-catalog-cache-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const scriptPath = join(dir, "tool-server.mjs");
  await writeFile(scriptPath, "// v1\n");
  await chmod(scriptPath, 0o755);

  let clock = 1_000;
  const cache = createInMemoryMcpToolCatalog({
    capacity: 2,
    ttlMs: 10_000,
    maxEntryBytes: 64 * 1024,
    now: () => clock,
  });

  const stdioConfig: McpStdioServerConfig = {
    type: "stdio",
    command: process.execPath,
    args: [scriptPath],
    env: { MODE: "alpha" },
    sandbox: { mode: "workspace-write", network: "off", writableFolders: [dir] },
  };
  const httpConfig: McpServerConfig = { type: "http", url: "http://127.0.0.1:9999/mcp" };

  // Session 1: miss -> publish connected stdio + http.
  const pub1 = await cache.prepareAsync({
    servers: { local: stdioConfig, remote: httpConfig },
    workingDirectory: dir,
    workspaceIdentity: "ws-1",
  });
  assert.equal(pub1.lookup.status, "incomplete");
  pub1.publish({
    local: {
      status: { name: "local", type: "stdio", status: "connected", toolCount: 1, updatedAt: new Date().toISOString() },
      tools: [makeFakeToolDescriptor("local", "search", "Search workspace")],
      toolsVersion: "1",
    },
    remote: {
      status: { name: "remote", type: "http", status: "connected", toolCount: 1, updatedAt: new Date().toISOString() },
      tools: [makeFakeToolDescriptor("remote", "fetch", "Remote fetch")],
      toolsVersion: "1",
    },
  });
  assert.equal(cache.stats().entries, 1, "only stdio servers are cached, never remote HTTP");

  // Session 2: stdio hits with cached:true descriptor; remote remains uncached.
  const pub2 = await cache.prepareAsync({
    servers: { local: stdioConfig },
    workingDirectory: dir,
    workspaceIdentity: "ws-1",
  });
  assert.equal(pub2.lookup.status, "complete");
  assert.equal(pub2.lookup.byServer.local?.length, 1);
  assert.equal(pub2.lookup.byServer.local?.[0]?.cached, true);
  assert.equal(pub2.lookup.byServer.local?.[0]?.toolName, "search");

  // Modifying sandbox or env changes the SHA-256 fingerprint and invalidates the hit.
  const keyBase = await computeStdioToolCatalogKeyAsync({
    serverName: "local",
    config: stdioConfig,
    scope: { workingDirectory: dir, workspaceIdentity: "ws-1" },
  });
  const keySandboxChanged = await computeStdioToolCatalogKeyAsync({
    serverName: "local",
    config: {
      ...stdioConfig,
      sandbox: { mode: "read-only", network: "on", writableFolders: [dir] },
    },
    scope: { workingDirectory: dir, workspaceIdentity: "ws-1" },
  });
  const keyEnvChanged = await computeStdioToolCatalogKeyAsync({
    serverName: "local",
    config: { ...stdioConfig, env: { MODE: "beta" } },
    scope: { workingDirectory: dir, workspaceIdentity: "ws-1" },
  });
  assert.notEqual(keyBase, keySandboxChanged, "sandbox change must invalidate cache key");
  assert.notEqual(keyBase, keyEnvChanged, "env change must invalidate cache key");

  // Modifying the local script's size & mtime invalidates the cache immediately.
  await writeFile(scriptPath, "// v2 with extra bytes to change size\n");
  await utimes(scriptPath, new Date(2_000_000), new Date(2_000_000));
  const pubAfterEdit = await cache.prepareAsync({
    servers: { local: stdioConfig },
    workingDirectory: dir,
    workspaceIdentity: "ws-1",
  });
  assert.equal(pubAfterEdit.lookup.status, "incomplete", "script mtime/size change must invalidate cache");

  // Re-publish under new script fingerprint, then verify TTL expiry and LRU eviction.
  pubAfterEdit.publish({
    local: {
      status: { name: "local", type: "stdio", status: "connected", toolCount: 1, updatedAt: new Date().toISOString() },
      tools: [makeFakeToolDescriptor("local", "search_v2")],
      toolsVersion: "2",
    },
  });
  clock += 11_000;
  const expired = await cache.prepareAsync({
    servers: { local: stdioConfig },
    workingDirectory: dir,
    workspaceIdentity: "ws-1",
  });
  assert.equal(expired.lookup.status, "incomplete", "entry older than ttlMs must expire");

  // Failed snapshot clears cached entry immediately.
  const freshPub = await cache.prepareAsync({
    servers: { local: stdioConfig },
    workingDirectory: dir,
    workspaceIdentity: "ws-1",
  });
  freshPub.publish({
    local: {
      status: { name: "local", type: "stdio", status: "connected", toolCount: 1, updatedAt: new Date().toISOString() },
      tools: [makeFakeToolDescriptor("local", "search_v2")],
      toolsVersion: "3",
    },
  });
  assert.equal(cache.stats().entries, 1);
  freshPub.publish({
    local: {
      status: { name: "local", type: "stdio", status: "failed", toolCount: 0, updatedAt: new Date().toISOString() },
      toolsVersion: "4",
    },
  });
  assert.equal(cache.stats().entries, 0, "failed snapshot must evict cached entry");

  // Pool integration: getToolSnapshot surfaces cached tools ONLY while connecting.
  const poolCache = createInMemoryMcpToolCatalog({ now: () => clock });
  const seed = await poolCache.prepareAsync({
    servers: { slow: stdioConfig },
    workingDirectory: dir,
    workspaceIdentity: "ws-pool",
  });
  seed.publish({
    slow: {
      status: { name: "slow", type: "stdio", status: "connected", toolCount: 1, updatedAt: new Date().toISOString() },
      tools: [makeFakeToolDescriptor("slow", "cached_tool")],
      toolsVersion: "1",
    },
  });

  let finishConnect!: (status: McpServerStatus) => void;
  let currentStatus: McpServerStatus = {
    name: "slow",
    type: "stdio",
    status: "connecting",
    toolCount: 0,
    updatedAt: new Date().toISOString(),
  };
  let liveTools: McpToolDescriptor[] = [];

  const pool = createMcpConnectionPool({
    toolCatalogCache: poolCache,
    createAdapter: () => {
      const adapter: PooledMcpPort = {
        connectConfiguredServers: async () => ({ statuses: { slow: currentStatus }, tools: liveTools }),
        connectServer: async () =>
          await new Promise<McpServerStatus>((resolvePromise) => {
            finishConnect = resolvePromise;
          }),
        disconnectServer: async () => undefined,
        listTools: async () => liveTools,
        callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
        status: async () => ({ slow: currentStatus }),
        close: async () => {},
        getToolSnapshot: () => ({
          slow: { status: currentStatus, tools: liveTools, toolsVersion: liveTools.length ? "live-1" : undefined },
        }),
      };
      return adapter;
    },
  });

  const lease = pool.acquireLease({ sessionId: "s-1" }) as PooledMcpPort;
  const connectPromise = lease.connectConfiguredServers(
    { slow: stdioConfig },
    { workingDirectory: dir, workspaceIdentity: "ws-pool" },
  );
  await waitForCondition(() => Boolean(lease.getToolSnapshot?.().slow));
  const whileConnecting = lease.getToolSnapshot?.().slow;
  assert.equal(whileConnecting?.status.status, "connecting");
  assert.equal(whileConnecting?.tools?.[0]?.toolName, "cached_tool");

  currentStatus = {
    name: "slow",
    type: "stdio",
    status: "connected",
    toolCount: 1,
    updatedAt: new Date().toISOString(),
  };
  liveTools = [makeFakeToolDescriptor("slow", "live_tool")];
  finishConnect(currentStatus);
  await connectPromise;
  const afterConnected = lease.getToolSnapshot?.().slow;
  assert.equal(afterConnected?.tools?.[0]?.toolName, "live_tool");
  await lease.close();
  await pool.close();
});

test("WaitForMcpServers, async background startup, shared late-binding budget, and reconcileRuntimeMcpConfig", async () => {
  // Input/output validators & formatting.
  assert.deepEqual(parseWaitForMcpServersInput({}), {});
  assert.deepEqual(parseWaitForMcpServersInput({ servers: ["docs"] }), { servers: ["docs"] });
  assert.throws(() => parseWaitForMcpServersInput({ extra: true }), /unexpected property/u);
  assert.equal(safeParseWaitForMcpServersOutput({ ready: true }).success, false);

  const formatted = formatWaitForMcpServersModelContent({
    ready: false,
    connected: ["alpha"],
    failed: ["beta"],
    stillPending: ["gamma"],
    needsAuth: ["delta"],
    disabled: ["epsilon"],
    unknown: ["zeta"],
  });
  assert.equal(typeof formatted, "string");
  assert.match(String(formatted), /^ready: false/u);
  assert.match(String(formatted), /Connected.*alpha/u);
  assert.match(String(formatted), /Failed to connect: beta/u);
  assert.match(String(formatted), /Still connecting.*gamma/u);
  assert.match(String(formatted), /Orvlet MCP settings.*delta/u);
  assert.match(String(formatted), /Disabled.*Orvlet MCP settings.*epsilon/u);
  assert.match(String(formatted), /Unknown.*zeta/u);

  // Omitting empty groups.
  const onlyConnected = formatWaitForMcpServersModelContent({
    ready: true,
    connected: ["alpha"],
    failed: [],
    stillPending: [],
    needsAuth: [],
    disabled: [],
    unknown: [],
  });
  assert.equal(String(onlyConnected).split("\n").length, 2);

  // Exact + sanitized server name matching without substring false positives.
  assert.equal(parseMcpToolServerName("mcp__my_server__ping", ["my.server"]), "my.server");
  assert.equal(parseMcpToolServerName("mcp__my-server__ping", ["my-server"]), "my-server");
  assert.equal(parseMcpToolServerName("mcp__my__ping", ["my.server"]), undefined);

  // Status classification rules.
  const cfg: McpServerConfig = { type: "http", url: "http://127.0.0.1:1/mcp" };
  assert.equal(classifyMcpServerStatus(undefined, undefined), "not_configured");
  assert.equal(classifyMcpServerStatus({ ...cfg, enabled: false }, undefined), "disabled");
  assert.equal(
    classifyMcpServerStatus(cfg, {
      name: "a",
      type: "http",
      status: "failed",
      failureKind: "oauth_authorization_failed",
      toolCount: 0,
      updatedAt: new Date().toISOString(),
    }),
    "needs_auth",
  );

  // Async background startup + late-binding wait budget + WaitForMcpServers port.
  let resolveSlowConnect!: (snap: McpConnectionSnapshot) => void;
  let slowStatus: McpServerStatus = {
    name: "slow.srv",
    type: "http",
    status: "connecting",
    toolCount: 0,
    updatedAt: new Date().toISOString(),
  };
  let slowTools: McpToolDescriptor[] = [];
  const snapshotListeners = new Set<() => void>();

  const fakePort: PooledMcpPort = {
    connectConfiguredServers: () =>
      new Promise<McpConnectionSnapshot>((resolvePromise) => {
        resolveSlowConnect = resolvePromise;
      }),
    connectServer: async () => slowStatus,
    disconnectServer: async () => undefined,
    listTools: async () => slowTools,
    callTool: async () => ({ content: [{ type: "text", text: "ok" }] }),
    status: async () => ({ "slow.srv": slowStatus }),
    close: async () => {},
    onSnapshotChanged(listener) {
      snapshotListeners.add(listener);
      return () => snapshotListeners.delete(listener);
    },
    getToolSnapshot: () => ({
      "slow.srv": { status: slowStatus, tools: slowTools },
    }),
    async waitForServer(_serverName, { timeoutMs }) {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (slowStatus.status !== "connecting") return { timedOut: false };
        await new Promise((resolvePromise) => setTimeout(resolvePromise, 15));
      }
      return { timedOut: slowStatus.status === "connecting" };
    },
  };

  const runtime = makeFakeRuntime({
    mcpPort: fakePort,
    servers: { "slow.srv": cfg },
  });

  // Non-blocking startup returns immediately and registers WaitForMcpServers (ToolSearch absent).
  startMcpBackgroundStartup(runtime, { traceId: "t", spanId: "s" });
  assert.equal(runtime.mcpToolsRegistered, true);
  assert.equal(runtime.registry.has(WAIT_FOR_MCP_SERVERS_TOOL_NAME), true);

  // Short budget expires -> marks server exhausted and emits WaitForMcpServers hint.
  const shortBudget = createReplyLateBindingWaitBudget(40);
  const timedOutResolution = await waitForLateBindingMcpTool({
    runtime,
    toolName: "mcp__slow_srv__ping",
    budget: shortBudget,
  });
  assert.equal(timedOutResolution.status, "unavailable");
  if (timedOutResolution.status === "unavailable") {
    assert.equal(timedOutResolution.classification, "pending");
    assert.match(timedOutResolution.message, /WaitForMcpServers/u);
  }
  assert.equal(shortBudget.hasExhausted("slow.srv"), true);

  // WaitForMcpServers matches sanitized name ("slow_srv") and rejects substring ("slow").
  const waitEntry = createWaitForMcpServersToolEntry(
    createRuntimeMcpServerWaitPort(runtime, { waitMs: 30 }),
  );
  const waitResult = (await waitEntry.handler(
    { servers: ["slow_srv", "slow"] },
    { abortSignal: new AbortController().signal } as never,
  )) as { ready: boolean; stillPending: string[]; unknown: string[] };
  assert.equal(waitResult.ready, false);
  assert.deepEqual(waitResult.stillPending, ["slow.srv"]);
  assert.deepEqual(waitResult.unknown, ["slow"]);

  // Server finishes connecting -> late-binding immediately registers and returns ready.
  slowStatus = {
    name: "slow.srv",
    type: "http",
    status: "connected",
    toolCount: 1,
    updatedAt: new Date().toISOString(),
  };
  slowTools = [
    {
      serverName: "slow.srv",
      toolName: "ping",
      name: "mcp__slow_srv__ping",
      description: "Ping tool",
      inputSchema: { type: "object" },
    },
  ];
  resolveSlowConnect({ statuses: { "slow.srv": slowStatus }, tools: slowTools });
  for (const listener of snapshotListeners) listener();

  const readyResolution = await waitForLateBindingMcpTool({
    runtime,
    toolName: "mcp__slow_srv__ping",
    budget: createReplyLateBindingWaitBudget(1_000),
  });
  assert.equal(readyResolution.status, "ready");
  assert.equal(runtime.registry.has("mcp__slow_srv__ping"), true);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(snapshotListeners.size, 0, "startup observation ends when all servers have settled");

  // Reconciling empty server config disconnects and unregisters removed tools.
  await reconcileRuntimeMcpConfig(runtime, {});
  assert.equal(runtime.registry.has("mcp__slow_srv__ping"), false);
});

test("catalog lookup cannot reacquire a revoked server after a newer configuration", async (t) => {
  const cache = createInMemoryMcpToolCatalog();
  const oldLookup = Promise.withResolvers<ReturnType<typeof cache.prepare>>();
  let started = 0;
  const pool = createMcpConnectionPool({
    toolCatalogCache: {
      ...cache,
      prepareAsync: (scope) => scope.servers.old ? oldLookup.promise : Promise.resolve(cache.prepare(scope)),
    },
    createAdapter() { started++; throw new Error("Revoked launch"); },
  });
  t.after(() => pool.close());
  const lease = pool.acquireLease({ leaseId: "reload" });
  const first = lease.connectConfiguredServers({ old: { type: "stdio", command: "unused" } });
  await lease.connectConfiguredServers({});
  oldLookup.resolve(cache.prepare({ servers: {} }));
  await first;
  assert.equal(started, 0);
  assert.deepEqual(await lease.status(), {});
});

test("ToolSearch coexists with the wait tool and display-only descriptors cannot satisfy a wait", async () => {
  const server = "documents";
  const config = { type: "stdio" as const, command: "unused" };
  const pending = Promise.withResolvers<McpConnectionSnapshot>();
  const status = {
    name: server, type: "stdio" as const, status: "connecting" as const, toolCount: 0, updatedAt: "first",
  };
  let waits = 0;
  const port = {
    close: async () => {},
    connectConfiguredServers: () => pending.promise,
    disconnectServer: async () => undefined,
    status: async () => ({ [server]: status }),
    listTools: async () => [],
    getToolSnapshot: () => ({
      [server]: { status, tools: [{ ...makeFakeToolDescriptor(server, "read"), cached: true }] },
    }),
    async waitForServer() { waits++; return { timedOut: true }; },
  } as unknown as PooledMcpPort;
  const runtime = makeFakeRuntime({ mcpPort: port, servers: { [server]: config }, withToolSearch: true });
  startMcpBackgroundStartup(runtime, runtime.rootTraceContext);
  assert.ok(runtime.registry.has("ToolSearch"));
  assert.ok(runtime.registry.has(WAIT_FOR_MCP_SERVERS_TOOL_NAME));
  const resolve = () => waitForLateBindingMcpTool({
    runtime, toolName: "mcp__documents__read", budget: createReplyLateBindingWaitBudget(),
  });
  assert.equal((await resolve()).status, "unavailable");
  assert.equal((await resolve()).status, "unavailable");
  assert.equal(waits, 1);
  status.updatedAt = "next";
  assert.equal((await resolve()).status, "unavailable");
  assert.equal(waits, 2);
  assert.equal(runtime.registry.has("mcp__documents__read"), false);
  runtime.config.agentProfile = { mcpServers: [] } as never;
  const hidden = await createRuntimeMcpServerWaitPort(runtime).waitForServers([server]);
  assert.deepEqual(hidden.unknown, [server]);
  assert.equal(waits, 2, "A hidden server must not reveal its connection status");
  await reconcileRuntimeMcpConfig(runtime, {}, { enabled: false, nonBlocking: true });
  assert.equal(runtime.registry.has(WAIT_FOR_MCP_SERVERS_TOOL_NAME), false);
  pending.resolve({ statuses: {}, tools: [] });
});

test("dynamic-mcp-config: WatchedSource reloads preserve project-mcp-gate folder trust, approval fingerprints, and stdio sandbox", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-dynamic-mcp-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  const home = join(root, "home");
  const workspace = join(root, "workspace");
  const storageRoot = join(root, "cli-storage");
  await mkdir(join(workspace, ".git"), { recursive: true });
  await mkdir(home, { recursive: true });

  const projectServer: McpStdioServerConfig = {
    type: "stdio",
    command: process.execPath,
    args: ["-e", "process.exit(0)"],
    sandbox: { mode: "workspace-write", network: "off", writableFolders: [workspace] },
  };
  await mkdir(join(workspace, ".orvlet"), { recursive: true });
  await writeFile(
    join(workspace, ".orvlet", "config.json"),
    JSON.stringify({ mcp: { servers: { proj_tool: projectServer } } }),
  );

  const env = { ...process.env, HOME: home };
  const source = await createDynamicMcpConfigSource({
    workingDirectory: workspace,
    cliStorageRoot: storageRoot,
    skipUserConfig: true,
    env,
    debounceMs: 25,
  });
  t.after(() => source.close());

  // Initially untrusted: project server is in configuredServers, blocked in gate, omitted from servers.
  const initial = source.getSnapshot();
  assert.ok(initial.configuredServers.proj_tool);
  assert.equal(initial.servers.proj_tool, undefined, "untrusted project MCP server must be blocked");
  assert.equal(initial.untrustedProjectMcpServers.has("proj_tool"), true);

  let notified = 0;
  source.subscribe(() => {
    notified += 1;
  });

  // Write folder trust + matching per-declaration launch approval, then flush.
  const trustPath = join(home, ...FOLDER_TRUST_PATH_SEGMENTS);
  const approvalsPath = join(home, ...PROJECT_MCP_APPROVALS_PATH_SEGMENTS);
  await mkdir(join(trustPath, ".."), { recursive: true });
  await mkdir(join(approvalsPath, ".."), { recursive: true });
  const key = folderTrustKey({ workspacePath: workspace });
  const fingerprint = initial.projectMcpGate.blocked.get("proj_tool")?.approval?.fingerprint;
  assert.ok(fingerprint);
  assert.equal(fingerprint, projectMcpFingerprint(initial.configuredServers.proj_tool));

  await writeFile(
    trustPath,
    JSON.stringify({
      version: 1,
      migrated: true,
      folders: { [key]: { decision: "trusted", decidedAt: 1, source: "prompt" } },
    }),
  );
  await writeFile(
    approvalsPath,
    JSON.stringify({
      version: 1,
      workspaces: {
        [key]: {
          servers: {
            proj_tool: { fingerprint, approvedAt: 1 },
          },
        },
      },
    }),
  );

  await source.flush();

  const approved = source.getSnapshot();
  assert.ok(notified >= 1, "subscriber must be notified when approval changes effective snapshot");
  assert.equal(approved.untrustedProjectMcpServers.size, 0);
  assert.ok(approved.servers.proj_tool, "approved project server must be exposed after reload");
  assert.deepEqual(
    approved.servers.proj_tool.type === "stdio" ? approved.servers.proj_tool.sandbox : undefined,
    projectServer.sandbox,
    "per-server stdio sandbox configuration must be preserved across dynamic reloads",
  );
});
