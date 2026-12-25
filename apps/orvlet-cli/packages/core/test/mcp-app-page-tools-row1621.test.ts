// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-app-page-tools-row1621.test.ts
// Row 1621 CLI seam (specs/mcp-apps.md, "Agent-side owner"): a mount's page tools enter the
// session registry's model-visible list, a model-issued call through the real executor reaches
// the invoke port only after the permission broker allows it, and unmount removes the tools
// while a call already in flight still resolves honestly.
import assert from "node:assert/strict";
import { test } from "node:test";
import type { PermissionBrokerRequest, PermissionBrokerResult, SessionId } from "@orvlet/contracts";
import {
  listMcpAppPageToolsInRegistry,
  setMcpAppPageToolsInRegistry,
  type McpAppPageToolCallOutput,
  type McpAppPageToolInvokePort,
} from "../src/mcp/mcp-apps/page-tool-entries.js";
import { setMcpAppPageTools } from "../src/mcp/mcp-apps/page-tool-runtime.js";
import { ToolExecutorImpl } from "../src/tool/executor/impl.js";
import { createToolRegistry, type ToolRegistry } from "../src/tool/registry.js";
import { PermissionService } from "../src/permission/service.js";
import { selectPromptProfileTools } from "../src/tool/prompt-profile-tools.js";
import { promptInjectionSourceFor } from "../src/tool/executor/prompt-injection-check.js";

const MOUNT = "mount-1";
const EXPOSED = "mcpapp__fixture__ping";
const DESCRIPTOR = {
  name: EXPOSED,
  description: "Ping the page.",
  inputSchema: { type: "object", properties: { text: { type: "string" } } },
};

function okInvoke(calls: string[]): McpAppPageToolInvokePort {
  return {
    invoke: async (call) => {
      calls.push(`${call.mountId}:${call.exposedName}:${JSON.stringify(call.arguments)}`);
      return { content: [{ type: "text", text: "pong" }] };
    },
  };
}

function publish(registry: ToolRegistry, invoke: McpAppPageToolInvokePort, tools = [DESCRIPTOR]) {
  return setMcpAppPageToolsInRegistry(registry, {
    mountId: MOUNT,
    serverName: "fixture",
    tools,
    invoke,
  });
}

test("tool-list assembly includes page tools only while mounted, per mount", () => {
  const registry = createToolRegistry();
  const calls: string[] = [];
  assert.deepEqual(
    registry.toContracts().map((tool) => tool.name),
    [],
  );

  assert.deepEqual(publish(registry, okInvoke(calls)), [EXPOSED]);
  const offered = registry.toContracts().find((tool) => tool.name === EXPOSED);
  assert.ok(offered, "the page tool is model-visible while mounted");
  assert.equal(offered.description, "Ping the page.");
  assert.equal(offered.needsApproval, true);
  assert.deepEqual(listMcpAppPageToolsInRegistry(registry, MOUNT), [EXPOSED]);

  // Compact keeps integration tools the user enabled: a mounted app's tools stay selectable,
  // and their results are scanned as untrusted MCP-source content like a server tool's.
  const compact = selectPromptProfileTools(registry.toContracts(), {
    profile: "compact",
    planEnabled: false,
  });
  assert.deepEqual(
    compact.map((tool) => tool.name),
    [EXPOSED],
  );
  assert.equal(
    promptInjectionSourceFor(
      registry.get(EXPOSED)!,
      {},
      { workingDirectory: "/tmp", workspaceRoot: "/tmp" },
    ),
    "mcp",
  );

  // A re-register replaces the mount's set atomically.
  publish(registry, okInvoke(calls), [
    { name: "mcpapp__fixture__echo", inputSchema: { type: "object", properties: {} } },
  ]);
  assert.deepEqual(
    registry.toContracts().map((tool) => tool.name),
    ["mcpapp__fixture__echo"],
  );

  // Unregister / unmount (empty set) removes them again.
  assert.deepEqual(publish(registry, okInvoke(calls), []), []);
  assert.deepEqual(registry.toContracts(), []);
  assert.deepEqual(listMcpAppPageToolsInRegistry(registry, MOUNT), []);
  assert.deepEqual(calls, [], "publishing never invokes the page");
});

test("the runtime method publishes into the session registry and drops the cached tool list", () => {
  const registry = createToolRegistry();
  const runtime = { registry, cachedTools: [{ name: "stale" }] };
  const result = setMcpAppPageTools.call(runtime as never, {
    mountId: MOUNT,
    serverName: "fixture",
    tools: [DESCRIPTOR],
    invoke: okInvoke([]),
  });
  assert.deepEqual(result, { registered: [EXPOSED] });
  assert.equal(runtime.cachedTools, null, "the next model request must see the live set");
  assert.ok(registry.has(EXPOSED));
});

test("publish re-validation refuses a bad set whole and changes nothing", () => {
  const registry = createToolRegistry();
  publish(registry, okInvoke([]));
  // Wrong server namespace.
  assert.throws(
    () =>
      publish(registry, okInvoke([]), [
        { name: "mcpapp__other__ping", inputSchema: { type: "object" } },
      ]),
    /not exposed under mcpapp__fixture__/,
  );
  // Not namespaced at all.
  assert.throws(
    () => publish(registry, okInvoke([]), [{ name: "Bash", inputSchema: { type: "object" } }]),
    /not exposed under/,
  );
  // Duplicate exposed name.
  assert.throws(() => publish(registry, okInvoke([]), [DESCRIPTOR, DESCRIPTOR]), /published twice/);
  // Oversized schema.
  assert.throws(
    () =>
      publish(registry, okInvoke([]), [
        { name: EXPOSED, inputSchema: { type: "object", big: "x".repeat(8_193) } },
      ]),
    /over 8192/,
  );
  assert.deepEqual(
    registry.toContracts().map((tool) => tool.name),
    [EXPOSED],
    "the previously published set is untouched",
  );
});

test("a page tool can never take a name another owner already holds", () => {
  const registry = createToolRegistry();
  publish(registry, okInvoke([]));
  assert.throws(
    () =>
      setMcpAppPageToolsInRegistry(registry, {
        mountId: "mount-2",
        serverName: "fixture",
        tools: [DESCRIPTOR],
        invoke: okInvoke([]),
      }),
    /already registered by another open app/,
  );
});

interface ExecutorHarness {
  requests: PermissionBrokerRequest[];
  invokes: string[];
  events: string[];
  run: (
    input?: Record<string, unknown>,
  ) => Promise<{ success: boolean; output: unknown; modelContent?: unknown }>;
}

function executorHarness(options: {
  registry: ToolRegistry;
  answer: PermissionBrokerResult;
  invokes: string[];
  events: string[];
}): ExecutorHarness {
  const requests: PermissionBrokerRequest[] = [];
  const instance = new ToolExecutorImpl({
    registry: options.registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        options.events.push("approval-asked");
        requests.push(request);
        return options.answer;
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => null,
      saveProjectPermission: async ({ permission }: { permission: unknown }) => permission,
    } as never,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode: "build",
  });
  return {
    requests,
    invokes: options.invokes,
    events: options.events,
    run: (input = { text: "hello" }) =>
      instance.execute({
        id: `call_${requests.length}_${options.invokes.length}`,
        name: EXPOSED,
        input,
      }) as Promise<{
        success: boolean;
        output: unknown;
        modelContent?: unknown;
      }>,
  };
}

test("a model-issued call reaches the invoke port only after approval; a denial never invokes", async () => {
  const events: string[] = [];
  const invokes: string[] = [];
  const registry = createToolRegistry();
  const invoke: McpAppPageToolInvokePort = {
    invoke: async (call) => {
      events.push("invoked");
      invokes.push(call.exposedName);
      return { content: [{ type: "text", text: `pong: ${String(call.arguments.text)}` }] };
    },
  };
  publish(registry, invoke);

  const denied = executorHarness({
    registry,
    answer: { decision: "deny", reason: "no" },
    invokes,
    events,
  });
  const deniedResult = await denied.run();
  assert.equal(deniedResult.success, false);
  assert.deepEqual(invokes, [], "a denied call never reaches the invoke port");
  assert.deepEqual(events, ["approval-asked"]);

  const allowed = executorHarness({
    registry,
    answer: { decision: "allow", reason: "ok" },
    invokes,
    events,
  });
  const allowedResult = await allowed.run();
  assert.equal(allowedResult.success, true);
  assert.deepEqual(
    events,
    ["approval-asked", "approval-asked", "invoked"],
    "approval precedes the invoke",
  );
  assert.deepEqual(invokes, [EXPOSED]);
  assert.deepEqual(allowedResult.output, { content: [{ type: "text", text: "pong: hello" }] });
  // Every run asks: no "always allow" is offered for an ephemeral page definition.
  assert.equal(allowed.requests[0]?.toolName, EXPOSED);
});

test("unmount mid-call removes the tool and the waiting call still resolves honestly", async () => {
  const registry = createToolRegistry();
  let releaseInvoke: (result: McpAppPageToolCallOutput) => void = () => {};
  let invoked = false;
  const invoke: McpAppPageToolInvokePort = {
    invoke: () =>
      new Promise<McpAppPageToolCallOutput>((resolve) => {
        invoked = true;
        releaseInvoke = resolve;
      }),
  };
  publish(registry, invoke);
  const harness = executorHarness({
    registry,
    answer: { decision: "allow", reason: "ok" },
    invokes: [],
    events: [],
  });
  const pending = harness.run();
  for (let i = 0; i < 50 && !invoked; i++) await new Promise((r) => setTimeout(r, 5));
  assert.equal(invoked, true);

  // The app unmounts: its tools leave the model-visible list at once.
  publish(registry, invoke, []);
  assert.deepEqual(registry.toContracts(), []);

  // The bridge teardown answers the waiting call with an honest error, as in production.
  releaseInvoke({
    content: [{ type: "text", text: "The app closed before its tool answered" }],
    isError: true,
  });
  const result = await pending;
  assert.equal(result.success, true, "the call completes as an ordinary tool result");
  assert.deepEqual(result.output, {
    content: [{ type: "text", text: "The app closed before its tool answered" }],
    isError: true,
  });
});

test("an invoke failure (closed app, old Host, transport) becomes an honest error result", async () => {
  const registry = createToolRegistry();
  publish(registry, {
    invoke: async () => {
      throw new Error("The app is closed, so its tools are gone");
    },
  });
  const entry = registry.get(EXPOSED)!;
  const output = (await entry.handler({ text: "x" }, {
    toolCallId: "c1",
  } as never)) as McpAppPageToolCallOutput;
  assert.equal(output.isError, true);
  assert.match(output.content[0]?.text ?? "", /app is closed/);

  // Oversized arguments are refused before the invoke port is touched.
  let touched = false;
  publish(registry, {
    invoke: async () => {
      touched = true;
      return { content: [{ type: "text", text: "never" }] };
    },
  });
  const big = (await registry.get(EXPOSED)!.handler({ big: "x".repeat(65_537) }, {
    toolCallId: "c2",
  } as never)) as McpAppPageToolCallOutput;
  assert.equal(big.isError, true);
  assert.match(big.content[0]?.text ?? "", /65536/);
  assert.equal(touched, false);

  // An oversized page answer is bounded here too, not passed to the model raw.
  publish(registry, {
    invoke: async () => ({ content: [{ type: "text", text: "x".repeat(32_001) }] }),
  });
  const oversized = (await registry
    .get(EXPOSED)!
    .handler({}, { toolCallId: "c3" } as never)) as McpAppPageToolCallOutput;
  assert.equal(oversized.isError, true);
  assert.match(oversized.content[0]?.text ?? "", /32000/);
});
