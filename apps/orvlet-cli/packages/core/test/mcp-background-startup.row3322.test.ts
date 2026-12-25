// Background startup owns only the current session's initial definitions (specs/mcp-list-caching.md).
import assert from "node:assert/strict";
import test from "node:test";
import type { McpConnectionSnapshot, McpToolDescriptor } from "@orvlet/contracts";
import { desktopContextPrefix, desktopSkillListing } from "../src/runtime/methods/desktop-skill-listing.js";
import type { AgentRuntimeInternal } from "../src/runtime/internal.js";
import { mcpControlResolveTool, mcpControlSetToolPolicy } from "../src/runtime/mcp-control.js";
import { initializeMcp, reconcileRuntimeMcpConfig, createReplyLateBindingWaitBudget, waitForLateBindingMcpTool } from "../src/runtime/methods/mcp.js";
import { resolveSubagentMcpAccess } from "../src/runtime/methods/subagent.js";
import { setTaskMcpServerEnabled, taskDisabledMcpToolNames } from "../src/runtime/methods/task-mcp-servers.js";
import { createToolRegistry } from "../src/tool/registry.js";

function session() {
  const shutdown = new AbortController();
  const registry = createToolRegistry();
  const listeners = new Set<() => void>();
  const startup = Promise.withResolvers<McpConnectionSnapshot>();
  const resources = Promise.withResolvers<string[]>();
  let resourceChecks = 0;
  const descriptor = (serverName: string): McpToolDescriptor => ({
    serverName, toolName: "lookup", inputSchema: { type: "object" },
  });
  const servers = Object.fromEntries(["first", "blocked", "removed", "off", "last", "disabled", "replaced"].map((key) =>
    [key, { type: "stdio", command: "unused" }]));
  const tools: McpToolDescriptor[] = [];
  const status = { status: "connected" as const, transport: "stdio" as const, updatedAt: new Date().toISOString(), toolCount: 1 };
  const statuses = () => Object.fromEntries(tools.map((tool) => [tool.serverName, status]));
  const jobs: Promise<unknown>[] = [];
  let invalidations = 0;
  const runtime = {
    registry, config: { taskType: "interactive", mcp: { enabled: true, servers, asyncStartup: true }, toolDisallowlist: ["mcp__blocked__lookup"] },
    taskDisabledMcpServers: new Set(["off"]),
    createEvent: () => ({}),
    appendEvent: async () => {},
    shutdownSignal: shutdown.signal,
    rootTraceContext: { traceId: "trace", spanId: "span" },
    mcpPort: {
      onSnapshotChanged(listener: () => void) {
        listeners.add(listener);
        return () => listeners.delete(listener);
      },
      getToolSnapshot: () => Object.fromEntries(tools.map((tool) => [tool.serverName, { status, tools: [tool] }])),
      listTools: async () => tools,
      status: async () => statuses(),
      listResourceServers: () => { resourceChecks++; return resources.promise; },
      readResource: async () => ({ contents: [] }),
    },
    startMcpStartup: () => startup.promise,
    mcpStartupPromise: startup.promise,
    trackResidencyBlockingWork: (job: Promise<unknown>) => { jobs.push(job); return job; },
    invalidateToolCache: () => { invalidations++; },
  } as unknown as AgentRuntimeInternal;
  return {
    runtime, registry, listeners, resources, servers,
    invalidations: () => invalidations,
    resourceChecks: () => resourceChecks,
    initialize: () => initializeMcp.call(runtime, runtime.rootTraceContext),
    connect: (...names: string[]) => {
      tools.push(...names.map(descriptor));
      for (const notify of listeners) notify();
    },
    settle: () => startup.resolve({ statuses: statuses(), tools }),
    shutdown: () => { runtime.shuttingDown = true; shutdown.abort(); },
    finished: () => Promise.all(jobs),
  };
}

test("only current, enabled, admitted definitions are registered and late snapshots preserve a session denial", async () => {
  const s = session();
  s.runtime.config.mcp!.servers!.disabled = { type: "stdio", command: "unused", enabled: false };
  s.connect("first", "disabled");
  await s.initialize();
  await s.initialize();
  assert.equal(s.listeners.size, 1);
  assert.equal(s.registry.has("mcp__first__lookup"), true);
  assert.equal(s.registry.has("mcp__disabled__lookup"), false);
  s.resources.resolve(["first"]);
  await mcpControlSetToolPolicy(s.runtime, "first", "lookup", "ask");
  assert.equal(s.registry.get("mcp__first__lookup")?.permission?.alwaysAsk, true);
  await mcpControlSetToolPolicy(s.runtime, "first", "lookup", "deny");
  assert.equal(s.registry.has("mcp__first__lookup"), false);
  delete s.runtime.config.mcp!.servers!.removed;
  s.runtime.config.mcp!.servers!.replaced = { type: "stdio", command: "replacement" };
  s.connect("blocked", "removed", "replaced", "last");
  assert.deepEqual(s.registry.list().filter((n) => n.startsWith("mcp__")), ["mcp__last__lookup"]);
  s.settle();
  await s.finished();
  assert.equal(s.listeners.size, 0);
  assert.equal(s.registry.has("ListMcpResources"), true);
  assert.equal(s.registry.has("ReadMcpResource"), true);
  assert.equal(s.registry.has("mcp__first__lookup"), false);
  await assert.rejects(mcpControlResolveTool(s.runtime, "first", "lookup"), /never run/u);
});

test("a resource-only peer publishes while another handshake is pending and duplicate notifications are free", async () => {
  const s = session();
  await s.initialize();
  const before = s.invalidations();
  Object.assign(s.runtime.mcpPort!, {
    getToolSnapshot: () => ({ first: { status: { status: "connected" }, tools: [] } }),
  });
  for (const notify of s.listeners) { notify(); notify(); }
  s.resources.resolve(["first"]);
  await new Promise<void>((resolve) => setImmediate(resolve));
  assert.equal(s.resourceChecks(), 1);
  assert.ok(s.invalidations() > before);
  assert.equal(s.registry.has("ListMcpResources"), true);
  assert.equal(s.registry.has("ReadMcpResource"), true);
  assert.equal(s.listeners.size, 1);
  s.settle();
  await s.finished();
  assert.equal(s.resourceChecks(), 1);
  assert.equal(s.listeners.size, 0);
});

test("a tool that connected while its task switch was off is available only after the switch is restored", async () => {
  const s = session();
  await s.initialize();
  s.connect("off");
  s.settle();
  s.resources.resolve([]);
  await s.finished();
  const name = "mcp__off__lookup";
  const visible = () => s.registry.has(name) && !taskDisabledMcpToolNames.call(s.runtime).includes(name);
  assert.equal(visible(), false);
  await assert.rejects(mcpControlResolveTool(s.runtime, "off", "lookup"), /turned off/u);
  await setTaskMcpServerEnabled.call(s.runtime, { server: "off", enabled: true });
  assert.equal(visible(), true);
  assert.equal((await mcpControlResolveTool(s.runtime, "off", "lookup")).modelName, name);
  await setTaskMcpServerEnabled.call(s.runtime, { server: "off", enabled: false });
  assert.deepEqual(taskDisabledMcpToolNames.call(s.runtime), [name]);
  assert.equal(visible(), false);
});

test("a child cannot borrow a disabled late tool or dispatch after the switch changes during lookup", async () => {
  const s = session();
  await s.initialize();
  s.connect("first", "off");
  s.settle();
  s.resources.resolve([]);
  await s.finished();
  const calls: string[] = [];
  const parent = s.runtime.mcpPort!;
  const list = parent.listTools.bind(parent);
  parent.callTool = async ({ serverName }) => { calls.push(serverName); return { content: [] }; };
  const borrow = (mcpServers?: string[]) => resolveSubagentMcpAccess.call(s.runtime, {
    allowedTools: [], profile: { mcpServers }, agentType: "general-purpose",
  } as never);
  const child = await borrow();
  const call = (serverName: string) => child.port!.callTool({ serverName, toolName: "lookup", arguments: {} });
  assert.deepEqual(child.snapshot!.tools.map((d) => d.serverName), ["first"]);
  await assert.rejects(borrow(["off"]), /off/u);
  await assert.rejects(call("off"), /outside visible scope/u);
  await call("first");
  parent.listTools = async () => {
    await setTaskMcpServerEnabled.call(s.runtime, { server: "first", enabled: false });
    return list();
  };
  await assert.rejects(call("first"), /turned off/u);
  assert.deepEqual(await child.port!.listTools(), []);
  assert.deepEqual(await child.port!.status(), {});
  assert.deepEqual(calls, ["first"]);
});

test("runtime shutdown releases a pending subscription and blocks late tool and resource publication", async () => {
  const s = session();
  await s.initialize();
  assert.equal(s.listeners.size, 1);
  s.shutdown();
  assert.equal(s.listeners.size, 0);
  s.connect("first");
  s.settle();
  s.resources.resolve(["first"]);
  await s.finished();
  assert.equal(s.registry.has("mcp__first__lookup"), false);
  assert.equal(s.registry.has("ListMcpResources"), false);
});

for (const change of ["shutdown", "disable", "replace"] as const) {
  test(`${change} during resource discovery leaves the registry unchanged`, async () => {
    const s = session();
    await s.initialize();
    s.connect("first");
    s.settle();
    await new Promise<void>((resolve) => setImmediate(resolve));
    const before = s.registry.list();
    if (change === "shutdown") s.shutdown();
    else if (change === "disable") s.runtime.config.mcp!.enabled = false;
    else s.runtime.config.mcp = { enabled: true, servers: {} };
    s.resources.resolve(["first"]);
    await s.finished();
    assert.deepEqual(s.registry.list(), before);
    assert.equal(s.listeners.size, 0);
  });
}


test("reloading a named server revokes its previous tools and invalidates a pending lookup", async () => {
  const s = session();
  s.connect("first");
  await s.initialize();
  assert.ok(s.registry.has("mcp__first__lookup"));
  const original = s.registry.get("mcp__first__lookup")!;
  const delayed = Promise.withResolvers<McpToolDescriptor[]>();
  const newStartup = Promise.withResolvers<McpConnectionSnapshot>();
  Object.assign(s.runtime.mcpPort!, {
    listTools: () => delayed.promise,
    getToolSnapshot: () => ({}),
    status: async () => ({ first: { status: "connected" } }),
    disconnectServer: async () => undefined,
  });
  const dispatch = original.handler({}, {} as never);
  const lookup = waitForLateBindingMcpTool({
    runtime: s.runtime, toolName: "mcp__first__delayed", budget: createReplyLateBindingWaitBudget(),
  });
  Object.assign(s.runtime, { startMcpStartup: () => newStartup.promise });
  await reconcileRuntimeMcpConfig(s.runtime, {
    first: { type: "stdio", command: "replacement" },
  }, { nonBlocking: true });
  assert.equal(s.listeners.size, 1, "Only the replacement subscription survives");
  assert.equal(s.registry.has("mcp__first__lookup"), false);
  delayed.resolve([{ serverName: "first", toolName: "delayed", inputSchema: { type: "object" } }]);
  await assert.rejects(Promise.resolve(dispatch), /server changed/);
  assert.equal((await lookup).status, "unavailable");
  assert.equal(s.registry.has("mcp__first__delayed"), false);
  s.settle();
  s.resources.resolve([]);
  newStartup.resolve({ statuses: {}, tools: [] });
  await s.finished();
  assert.equal(s.registry.has("mcp__first__lookup"), false);
  assert.equal(s.listeners.size, 0);
});

test("a desktop prefix stays unchanged while the offered Skill listing appends only new lines", () => {
  const result = {
    metaUserAttachments: [{ source: "context_prefix", content: "static" }, { source: "skills_listing", content: "first" }],
  };
  const alpha = { name: "alpha", description: "One", path: "/ws/alpha/SKILL.md" };
  const beta = { name: "beta", description: "Two", path: "/ws/beta/SKILL.md" };
  const runtime = {
    config: { presentationSurface: "orvlet_desktop", taskType: "interactive" },
    latestContextBuildResult: result,
    skillLoadOutcome: { skills: [alpha] },
  } as unknown as AgentRuntimeInternal;
  const prefix = () => desktopContextPrefix(runtime, runtime.latestContextBuildResult!).metaUserAttachments;
  assert.deepEqual(prefix(), [result.metaUserAttachments[0]]);
  assert.equal(desktopSkillListing(runtime, [], [{ name: "Read" }]), undefined);
  const first = desktopSkillListing(runtime, [], [{ name: "Skill" }]);
  assert.ok(first);
  const before = structuredClone(first);
  assert.equal(desktopSkillListing(runtime, [first], [{ name: "Skill" }]), undefined);
  runtime.skillLoadOutcome!.skills.push(beta as never);
  const second = desktopSkillListing(runtime, [first], [{ name: "Skill" }]);
  assert.deepEqual(second?.metadata.skillsListingDelta?.names, ["beta"]);
  assert.deepEqual(first, before);
  assert.deepEqual(prefix(), [result.metaUserAttachments[0]]);
  result.metaUserAttachments.pop();
  assert.equal(desktopSkillListing(runtime, [], [{ name: "Skill" }]), undefined);
});
