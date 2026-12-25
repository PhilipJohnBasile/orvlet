// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/mcp-bridge-theme.ws2e.test.ts
// End-to-end WS-2E tests for `theme_read` and `theme_set` over `orvlet mcp serve` + Main
// `McpBridgeController` + `CustomThemeStore` over a real Unix socket.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import test, { type TestContext } from "node:test";
import {
  Client,
  ReadBuffer,
  serializeMessage,
  type JSONRPCMessage,
  type Transport,
} from "@modelcontextprotocol/client";
import { runMcpServeCommand } from "../apps/orvlet-cli/packages/cli/src/mcp-serve/command.ts";
import { McpBridgeController } from "../packages/desktop/src/main/mcpBridge/mcpBridgeController.ts";
import {
  handleThemeBridgeMethod,
  type McpBridgeThemeApproval,
} from "../packages/desktop/src/main/mcpBridge/mcpBridgeTheme.ts";
import { resolveMcpBridgePaths } from "../packages/desktop/src/main/mcpBridge/mcpBridgeFiles.ts";
import { McpBridgeRelay } from "../packages/desktop/src/main/mcpBridge/mcpBridgeRelay.ts";
import { McpBridgeRequestError } from "../packages/desktop/src/main/mcpBridge/mcpBridgeServer.ts";
import { callMcpBridge, McpBridgeClientError } from "../packages/shared/src/mcp-bridge-client.ts";
import type { McpBridgeWindowRequest } from "../packages/shared/src/mcp-bridge.ts";
import { createCustomThemeStore } from "../packages/services/src/theme/customThemeStore.ts";

class StreamClientTransport implements Transport {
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

type HarnessTaskStatus = "running" | "done" | "stopped" | "failed" | "approval" | "question";

async function setupHarness(
  t: TestContext,
  options: {
    serveExtraArgs?: readonly string[];
    windowOrder?: () => number[];
    tasksByWindow?: Record<number, Array<{ taskId: string; status: HarnessTaskStatus }>>;
  } = {},
) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-theme-mcp-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = resolveMcpBridgePaths(join(dir, "userData"), tmpdir());
  const themeStore = createCustomThemeStore({ themesDir: join(dir, "themes") });

  let activeThemeId = "clean";
  let activePublishedThemeId: string | undefined;
  let activeAppearance: "system" | "light" | "dim" | "dark" = "dark";
  let failWindowSet = false;
  let taskStatus: HarnessTaskStatus = "running";
  let allowConfirm = true;
  const confirmations: Array<{ windowId: number; request: McpBridgeThemeApproval }> = [];
  const relayedThemeSetWindowIds: number[] = [];

  const relay = new McpBridgeRelay({
    windowOrder: options.windowOrder ?? (() => [1]),
    send: (windowId, request: McpBridgeWindowRequest) => {
      queueMicrotask(() => {
        if (request.method === "capabilities") {
          relay.resolve(windowId, {
            requestId: request.requestId,
            ok: true,
            result: { knowledgeSearch: false },
          });
          return;
        }
        if (request.method === "tasks.list") {
          const configuredTasks = options.tasksByWindow?.[windowId];
          const tasks = configuredTasks
            ? configuredTasks.map((entry) => ({
                taskId: entry.taskId,
                title: "Restyle app",
                project: "Orvlet",
                workspace: `/work/orvlet-${windowId}`,
                remote: false,
                status: entry.status,
                since: 1000,
              }))
            : [
                {
                  taskId: "task-live",
                  title: "Restyle app",
                  project: "Orvlet",
                  workspace: "/work/orvlet",
                  remote: false,
                  status: taskStatus,
                  since: 1000,
                },
              ];
          relay.resolve(windowId, {
            requestId: request.requestId,
            ok: true,
            result: { tasks },
          });
          return;
        }
        if (request.method === "theme.registryRead") {
          relay.resolve(windowId, {
            requestId: request.requestId,
            ok: true,
            result: {
              activeThemeId,
              ...(activePublishedThemeId ? { activePublishedThemeId } : {}),
              activeAppearance,
            },
          });
          return;
        }
        if (request.method === "theme.registrySet") {
          relayedThemeSetWindowIds.push(windowId);
          if (failWindowSet) {
            relay.resolve(windowId, {
              requestId: request.requestId,
              ok: false,
              error: { code: "internal", message: "Simulated renderer failure." },
            });
            return;
          }
          const params = request.params as {
            themeId?: string;
            theme?: unknown;
            appearance?: "system" | "light" | "dim" | "dark";
          };
          if (params.themeId) {
            activeThemeId = params.themeId;
            activePublishedThemeId = params.theme ? params.themeId : undefined;
          }
          if (params.appearance) activeAppearance = params.appearance;
          relay.resolve(windowId, {
            requestId: request.requestId,
            ok: true,
            result: {
              applied: true,
              activeThemeId,
              ...(activePublishedThemeId ? { activePublishedThemeId } : {}),
              activeAppearance,
              published: Boolean(params.theme),
              contrastWarnings: [],
            },
          });
          return;
        }
        relay.resolve(windowId, {
          requestId: request.requestId,
          ok: false,
          error: { code: "not_found", message: `Unhandled method ${request.method}` },
        });
      });
      return true;
    },
  });

  const controller = new McpBridgeController({
    storePath: join(dir, "mcp-bridge.json"),
    paths,
    relay,
    themeStore,
    hostInfo: () => ({ name: "Orvlet", version: "test" }),
    logger: { info: () => undefined, warn: () => undefined },
    confirmStart: async () => false,
    confirmTheme: async (windowId, request) => {
      confirmations.push({ windowId, request });
      return allowConfirm;
    },
    resolveSnippet: async () => ({ snippet: "{}" }),
    onStateChanged: () => undefined,
  });

  await controller.configure({ enabled: true });
  t.after(() => controller.shutdown());

  const toServer = new PassThrough();
  const fromServer = new PassThrough();
  const stderr = new PassThrough();
  const exit = runMcpServeCommand({
    argv: ["serve", "--bridge-file", paths.bridgeFile, ...(options.serveExtraArgs ?? [])],
    stdin: toServer,
    stdout: fromServer,
    stderr,
    env: {},
    version: "test",
  });
  const client = new Client(
    { name: "Theme Agent", version: "1.0.0" },
    { versionNegotiation: { mode: "legacy" } },
  );
  await client.connect(new StreamClientTransport(fromServer, toServer));
  t.after(async () => {
    await client.close();
    toServer.end();
    await exit;
  });

  return {
    client,
    paths,
    themeStore,
    confirmations,
    relayedThemeSetWindowIds,
    setAllowConfirm: (v: boolean) => {
      allowConfirm = v;
    },
    setTaskStatus: (s: HarnessTaskStatus) => {
      taskStatus = s;
    },
    setFailWindowSet: (v: boolean) => {
      failWindowSet = v;
    },
  };
}

test("WS-2E: theme_read returns guide + active state; theme_set gates on confirmation, live turn, CSS policy, and rollback", async (t) => {
  const h = await setupHarness(t);

  // 1. theme_read exposes active theme, guide selectors, and empty published list
  const initial = await h.client.callTool({ name: "theme_read", arguments: {} });
  assert.equal(initial.isError, undefined, JSON.stringify(initial));
  const initialData = initial.structuredContent as {
    activeThemeId: string;
    activeAppearance: string;
    publishedThemes: unknown[];
    guide: { cssSelectors: string[]; cssMaxBytes: number };
  };
  assert.equal(initialData.activeThemeId, "clean");
  assert.equal(initialData.activeAppearance, "dark");
  assert.equal(initialData.publishedThemes.length, 0);
  assert.equal(initialData.guide.cssMaxBytes, 100_000);
  assert.ok(initialData.guide.cssSelectors.includes(":root"));

  // 2. Remote CSS URL is rejected before confirmation or disk write
  await assert.rejects(() =>
    h.client.callTool({
      name: "theme_set",
      arguments: {
        theme_id: "remote-evil",
        caller_task_id: "task-live",
        theme: { name: "Evil", css: `body { background: url("https://evil.example/a.png"); }` },
      },
    }),
  );
  assert.equal(h.confirmations.length, 0);

  // 3. Unconditional live-turn gating refuses missing or non-running caller_task_id before confirmation
  const missingCaller = await h.client.callTool({
    name: "theme_set",
    arguments: {
      theme_id: "ocean",
      appearance: "dark",
    },
  });
  assert.equal(missingCaller.isError, true);
  assert.equal(h.confirmations.length, 0);
  assert.equal(h.relayedThemeSetWindowIds.length, 0);

  for (const badStatus of ["done", "stopped", "failed", "approval", "question"] as const) {
    h.setTaskStatus(badStatus);
    const notRunning = await h.client.callTool({
      name: "theme_set",
      arguments: {
        theme_id: "solar-studio",
        appearance: "dark",
        caller_task_id: "task-live",
        theme: { name: "Solar Studio", dark: { background: "#141820", foreground: "#e8eef5" } },
      },
    });
    assert.equal(notRunning.isError, true, `expected ${badStatus} task to be refused`);
    assert.equal(h.confirmations.length, 0);
    assert.equal(await h.themeStore.readTheme("solar-studio"), null);
  }

  h.setTaskStatus("running");
  const unknownCaller = await h.client.callTool({
    name: "theme_set",
    arguments: {
      theme_id: "solar-studio",
      caller_task_id: "task-unknown",
      theme: { name: "Solar Studio", dark: { background: "#141820", foreground: "#e8eef5" } },
    },
  });
  assert.equal(unknownCaller.isError, true);
  assert.equal(h.confirmations.length, 0);
  assert.equal(await h.themeStore.readTheme("solar-studio"), null);

  // 4. Declined confirmation refuses cleanly and writes nothing to disk
  h.setAllowConfirm(false);
  const declined = await h.client.callTool({
    name: "theme_set",
    arguments: {
      theme_id: "solar-studio",
      appearance: "dark",
      caller_task_id: "task-live",
      theme: {
        name: "Solar Studio",
        dark: { background: "#555555", foreground: "#666666" },
        css: `:root { --radius: 0.75rem; }`,
      },
    },
  });
  assert.equal(declined.isError, true);
  assert.equal(h.confirmations.length, 1);
  assert.ok(h.confirmations[0]!.request.contrastWarningCount > 0);
  assert.equal(await h.themeStore.readTheme("solar-studio"), null);

  // 5. Confirmed live-turn publish writes theme, applies it, and appears in theme_read
  h.setAllowConfirm(true);
  const applied = await h.client.callTool({
    name: "theme_set",
    arguments: {
      theme_id: "solar-studio",
      appearance: "light",
      caller_task_id: "task-live",
      theme: {
        name: "Solar Studio",
        light: { background: "#f7f5f0", foreground: "#1a1a1a" },
        css: `:root { --radius: 0.75rem; }`,
      },
    },
  });
  assert.equal(applied.isError, undefined, JSON.stringify(applied));
  const appliedData = applied.structuredContent as {
    applied: boolean;
    activeThemeId: string;
    activeAppearance: string;
    published: boolean;
  };
  assert.equal(appliedData.applied, true);
  assert.equal(appliedData.activeThemeId, "solar-studio");
  assert.equal(appliedData.activeAppearance, "light");
  assert.equal(appliedData.published, true);

  const reread = await h.client.callTool({
    name: "theme_read",
    arguments: { theme_id: "solar-studio" },
  });
  const rereadData = reread.structuredContent as {
    requestedTheme: { id: string; theme: { name: string } };
  };
  assert.equal(rereadData.requestedTheme.id, "solar-studio");
  assert.equal(rereadData.requestedTheme.theme.name, "Solar Studio");

  // 6. Renderer failure rolls back newly published theme from disk
  h.setFailWindowSet(true);
  const rolledBack = await h.client.callTool({
    name: "theme_set",
    arguments: {
      theme_id: "rollback-test",
      caller_task_id: "task-live",
      theme: { name: "Rollback Test", css: `:root { --radius: 0.5rem; }` },
    },
  });
  assert.equal(rolledBack.isError, true);
  assert.equal(await h.themeStore.readTheme("rollback-test"), null);
});

test("WS-2E: defense-in-depth blocks direct bridge bypasses without callerTaskId and routes to the caller task's owning window", async (t) => {
  // Multi-window setup: window 1 is frontmost with a different task; window 2 owns `task-live`.
  const h = await setupHarness(t, {
    serveExtraArgs: ["--task-id", "task-live"],
    windowOrder: () => [1, 2],
    tasksByWindow: {
      1: [{ taskId: "task-other", status: "done" }],
      2: [{ taskId: "task-live", status: "running" }],
    },
  });

  // 1. Direct socket calls missing callerTaskId (both viaAgent: true and viaAgent omitted) fail closed BEFORE confirmation.
  for (const payload of [{ themeId: "ocean", viaAgent: true }, { themeId: "ocean" }]) {
    await assert.rejects(
      callMcpBridge("theme.registrySet", payload as never, {
        bridgeFilePath: h.paths.bridgeFile,
        client: { name: "Bypass Probe", version: "1.0.0" },
      }),
      (err: unknown) =>
        err instanceof McpBridgeClientError &&
        (err.code === "invalid_params" || err.code === "refused"),
    );
    assert.equal(h.confirmations.length, 0);
    assert.equal(h.relayedThemeSetWindowIds.length, 0);
  }

  // 2. Direct Main handler call with viaAgent: true and missing callerTaskId also refuses before confirmation.
  let directConfirmed = false;
  await assert.rejects(
    handleThemeBridgeMethod(
      {
        relay: {
          windows: () => [1, 2],
          ask: async () => ({ ok: true, result: {} }),
        } as never,
        findTask: async () => ({
          windowId: 2,
          task: {
            taskId: "task-live",
            title: "t",
            project: "p",
            workspace: "/w",
            remote: false,
            status: "running",
            since: 1,
          },
        }),
        confirmOnce: async () => undefined,
        confirmTheme: async () => {
          directConfirmed = true;
          return true;
        },
        log: () => undefined,
      },
      "theme.registrySet",
      { themeId: "ocean", viaAgent: true },
      { name: "Direct Probe", version: "1.0" },
      new AbortController().signal,
    ),
    (err: unknown) => err instanceof McpBridgeRequestError && err.error.code === "refused",
  );
  assert.equal(directConfirmed, false);

  // 3. Bound --task-id default supplies live callerTaskId and routes confirmation + relay to owning window 2 (not window 1).
  const applied = await h.client.callTool({
    name: "theme_set",
    arguments: { theme_id: "ocean", appearance: "dark" },
  });
  assert.equal(applied.isError, undefined, JSON.stringify(applied));
  assert.equal(h.confirmations.length, 1);
  assert.equal(h.confirmations[0]!.windowId, 2);
  assert.deepEqual(h.relayedThemeSetWindowIds, [2]);
});

test("theme_set refuses when the live turn's owner closes during task lookup", async () => {
  let windows = [1, 2];
  let confirmations = 0;
  let relays = 0;
  const relay = new McpBridgeRelay({
    windowOrder: () => windows,
    send: () => { relays += 1; return false; },
  });
  await assert.rejects(
    handleThemeBridgeMethod(
      {
        relay,
        findTask: async () => {
          windows = [1];
          return {
            windowId: 2,
            task: { taskId: "task-live", title: "Restyle", project: "Project", workspace: "/work", remote: false, status: "running", since: 1 },
          };
        },
        confirmOnce: async () => { confirmations += 1; },
        log: () => undefined,
      },
      "theme.registrySet",
      { themeId: "ocean", callerTaskId: "task-live", viaAgent: true },
      { name: "Test client", version: "1.0" },
      new AbortController().signal,
    ),
    (error: unknown) => error instanceof McpBridgeRequestError
      && error.error.code === "unavailable"
      && /owning Orvlet window/u.test(error.error.message),
  );
  assert.equal(confirmations, 0);
  assert.equal(relays, 0);
});
