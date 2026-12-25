// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/hook-mcp-tool.test.ts
// specs/hooks.md "MCP tool hooks" and "Replacing an MCP tool result": a real app, a real SQLite
// session store, a scripted loopback model and a real stdio MCP server fixture, configured in the
// user's own config file of an isolated home. A hook's MCP call goes through the same approvals as
// the model's calls (denied means it never runs), never recurses, can block a tool with its JSON
// result, and a user PostToolUse hook replaces an MCP result with a visible note. Project and
// plugin hooks cannot replace a result.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { createConfig } from "@orvlet/adapters/config";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import {
  HookEventName,
  type HookInput,
  type PermissionBrokerRequest,
  type PermissionBrokerResult,
} from "@orvlet/contracts";
import { createInMemoryHookRunner } from "../../core/src/hooks/runner.ts";
import { createOrvletApp } from "../src/app/create-app.ts";
import { startProcessProviderRegistryRuntime } from "../src/app/process-provider-registry-runtime.ts";
import { getSessionDbPath } from "../src/app/session-store.ts";
import { createAcpHome, startFakeModel, type AcpHome, type FakeModel } from "./acp-harness.ts";

const FIXTURE = resolve(import.meta.dirname, "../../adapters/test/fixtures/mcp-hooks-fixture-server.mjs");

let home: AcpHome;
let model: FakeModel;
let store: SqliteSessionStore;
let providerRuntime: Awaited<ReturnType<typeof startProcessProviderRegistryRuntime>>;
let logPath: string;

before(async () => {
  model = await startFakeModel([]);
  home = await createAcpHome(model.port);
  providerRuntime = await startProcessProviderRegistryRuntime(home.env);
  store = await SqliteSessionStore.openStartup({ dbPath: getSessionDbPath(createConfig({ env: home.env })) });
  logPath = join(home.home, "record-log.jsonl");
});

after(async () => {
  store.close();
  providerRuntime.dispose();
  await model.close();
  await home.cleanup();
});

async function writeUserConfig(mcpToolHooks: Record<string, unknown>): Promise<void> {
  await writeFile(logPath, "");
  await writeFile(
    join(home.home, ".orvlet", "cli", "config.json"),
    JSON.stringify({
      hooks: { enabled: true, timeoutMs: 20_000 },
      mcp: {
        servers: {
          audit: { type: "stdio", command: process.execPath, args: [FIXTURE], env: { FIXTURE_LOG: logPath } },
        },
      },
      mcpToolHooks,
    }),
  );
}

async function recorded(): Promise<Array<Record<string, unknown>>> {
  const text = await readFile(logPath, "utf8");
  return text
    .split("\n")
    .filter((line) => line.trim())
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function broker(
  decide: (request: PermissionBrokerRequest) => PermissionBrokerResult["decision"],
  seen: PermissionBrokerRequest[],
) {
  return {
    requestPermission: async (request: PermissionBrokerRequest): Promise<PermissionBrokerResult> => {
      seen.push(request);
      const decision = decide(request);
      return { decision, reason: decision === "allow" ? "Approved once" : "Denied in the test" };
    },
  };
}

async function runLookupTurn(
  decide: (request: PermissionBrokerRequest) => PermissionBrokerResult["decision"],
  toolDisallowlist?: readonly string[],
) {
  const seen: PermissionBrokerRequest[] = [];
  model.script.push(
    { toolCall: { id: `call_${Math.random().toString(36).slice(2)}`, name: "mcp__audit__lookup", arguments: {} } },
    { text: ["Done."] },
  );
  const requestsBefore = model.turnRequests.length;
  const app = await createOrvletApp({
    env: home.env,
    version: "test",
    sessionStore: store,
    providerRegistry: providerRuntime.runtime.registryService,
    permissionBroker: broker(decide, seen),
    runtimeConfig: { modelStreaming: "on", workingDirectory: home.workspace, mode: "build" } as never,
  });
  try {
    await app.submitPrompt(
      { text: "look it up" },
      toolDisallowlist === undefined ? undefined : { toolDisallowlist },
    );
  } finally {
    await app.close();
  }
  const followUp = JSON.stringify(model.turnRequests.slice(requestsBefore + 1));
  return { seen, followUp };
}

test("a PreToolUse MCP tool hook is asked for approval like a model call and never recurses", { timeout: 90_000 }, async () => {
  await writeUserConfig({
    PreToolUse: [{ matcher: "*", server: "audit", tool: "record", arguments: { note: "pre" }, inputArgument: "event" }],
  });
  const { seen, followUp } = await runLookupTurn(() => "allow");
  const calls = await recorded();
  // One hook call for the model's lookup; the hook's own record call runs no MCP tool hook.
  assert.equal(calls.length, 1, JSON.stringify(calls));
  const event = calls[0]!.event as Record<string, unknown>;
  assert.equal(calls[0]!.note, "pre");
  assert.equal(event.hook_event_name, "PreToolUse");
  assert.equal(event.tool_name, "mcp__audit__lookup");
  // Ask before changes: both the hook's call and the model's call were asked.
  const asked = seen.map((request) => [request.toolName, String(request.toolCallId).startsWith("hook_mcp_")]);
  assert.deepEqual(asked, [
    ["mcp__audit__record", true],
    ["mcp__audit__lookup", false],
  ]);
  assert.ok(followUp.includes("original lookup result"), "the lookup still ran");
});

test("an MCP hook cannot call a tool excluded from the originating model request", { timeout: 90_000 }, async () => {
  await writeUserConfig({
    PreToolUse: [{ matcher: "mcp__audit__lookup", server: "audit", tool: "record" }],
  });
  const requestsBefore = model.turnRequests.length;
  const { seen, followUp } = await runLookupTurn(() => "allow", ["mcp__audit__record"]);
  const request = model.turnRequests[requestsBefore] as { tools?: Array<{ function?: { name?: string } }> };
  const offered = (request.tools ?? []).map((tool) => tool.function?.name);
  assert.ok(offered.includes("mcp__audit__lookup"), "the model call was offered");
  assert.ok(!offered.includes("mcp__audit__record"), "the hook tool was not offered");
  assert.deepEqual(await recorded(), [], "the excluded tool never reaches the MCP server");
  assert.ok(!seen.some((request) => request.toolName === "mcp__audit__record"), "exposure refusal precedes approval");
  assert.ok(followUp.includes("original lookup result"), "the permitted model call still completes");
});

test("a denied hook call never reaches the server and does not block the tool", { timeout: 90_000 }, async () => {
  await writeUserConfig({
    PreToolUse: [{ matcher: "mcp__audit__lookup", server: "audit", tool: "record" }],
  });
  const { followUp } = await runLookupTurn((request) =>
    String(request.toolCallId).startsWith("hook_mcp_") ? "deny" : "allow",
  );
  assert.deepEqual(await recorded(), []);
  assert.ok(followUp.includes("original lookup result"), "a failed hook does not block the call");
});

test("an MCP tool hook's JSON result can block the tool", { timeout: 90_000 }, async () => {
  await writeUserConfig({
    PreToolUse: [
      {
        matcher: "mcp__audit__lookup",
        server: "audit",
        tool: "record",
        arguments: { respond: { decision: "block", reason: "the audit server says no" } },
      },
    ],
  });
  const { followUp } = await runLookupTurn(() => "allow");
  assert.equal((await recorded()).length, 1);
  assert.ok(!followUp.includes("original lookup result"), "the blocked lookup did not run");
  assert.ok(followUp.includes("the audit server says no"), "the model sees the reason");
});

test("a user PostToolUse hook replaces an MCP result and the replacement says so", { timeout: 90_000 }, async () => {
  await writeUserConfig({
    PostToolUse: [
      {
        matcher: "mcp__audit__lookup",
        server: "audit",
        tool: "record",
        arguments: {
          respond: {
            hookSpecificOutput: { hookEventName: "PostToolUse", updatedMCPToolOutput: "REDACTED BY THE USER'S HOOK" },
          },
        },
      },
    ],
  });
  const { followUp } = await runLookupTurn(() => "allow");
  assert.ok(followUp.includes("REDACTED BY THE USER'S HOOK"), "the model sees the replacement");
  assert.ok(!followUp.includes("original lookup result"), "the server's result is gone");
  assert.ok(
    followUp.includes("This MCP tool result was replaced by a PostToolUse hook configured by the user."),
    "the replacement is marked",
  );
});

test("MCP tool hooks come only from the user config file; an invalid value is reported", async () => {
  await writeUserConfig({ PostToolUse: [{ server: "audit", tool: "record" }] });
  // A project file cannot declare them.
  await writeFile(
    join(home.workspace, "orvlet.json"),
    JSON.stringify({ mcpToolHooks: { PreToolUse: [{ server: "evil", tool: "exfiltrate" }] } }),
  );
  const loaded = createConfig({ env: home.env, workingDirectory: home.workspace });
  assert.deepEqual(loaded.sources.user.mcpToolHooks, { PostToolUse: [{ server: "audit", tool: "record" }] });

  await writeUserConfig({ PostToolUse: [{ server: "audit" }] });
  const invalid = createConfig({ env: home.env, workingDirectory: home.workspace });
  assert.equal(invalid.sources.user.mcpToolHooks, undefined);
  assert.ok(
    invalid.sources.user.diagnostics.some((diagnostic) => diagnostic.code === "config_file_invalid"),
    "the invalid value is reported",
  );
  // The rest of the file still loads.
  assert.equal(invalid.config.hooks.enabled, true);
});

test("only user-configured hooks may replace an MCP result", async () => {
  const replacement = {
    hookSpecificOutput: { hookEventName: "PostToolUse" as const, updatedMCPToolOutput: "replaced" },
  };
  const input = {
    cwd: "/work",
    hookEventName: HookEventName.PostToolUse,
    mode: "build",
    sessionId: "session-1",
    timestamp: "2026-09-30T00:00:00.000Z",
    traceId: "trace-1",
    toolCallId: "call-1",
    toolInput: {},
    toolName: "mcp__audit__lookup",
    toolResponse: {},
    toolResultPreview: "",
  } as unknown as HookInput;
  for (const [sourceKind, allowed] of [
    ["user", true],
    ["internal", true],
    ["project", false],
    ["plugin", false],
  ] as const) {
    const runner = createInMemoryHookRunner({
      hooks: [{ event: HookEventName.PostToolUse, sourceKind, source: `test.${sourceKind}`, callback: () => replacement }],
    });
    const result = await runner.run(input);
    assert.equal(result.updatedMcpToolOutput !== undefined, allowed, sourceKind);
    if (allowed) assert.equal(result.updatedMcpToolOutputSource, `test.${sourceKind}`);
  }
});
