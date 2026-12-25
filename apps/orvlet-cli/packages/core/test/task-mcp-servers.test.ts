// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/task-mcp-servers.test.ts
// Connectors for this task (specs/composer-controls.md, "Connectors for this task"): the runtime's
// set is persisted before it changes, recorded as an event, restored on resume, and turns into the
// hidden tool names of those servers; resource listing and reading of a turned-off server fail.
import assert from "node:assert/strict";
import test from "node:test";
import {
  SESSION_ENTRY_TASK_MCP_SERVERS,
  SessionEventType,
  type McpPort,
  type McpToolDescriptor,
  type SessionEntryInfo,
} from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import {
  excludeTaskDisabledMcpResources,
  getTaskDisabledMcpServers,
  restoreTaskMcpServers,
  setTaskMcpServerEnabled,
  taskDisabledMcpToolNames,
} from "../src/runtime/methods/task-mcp-servers.ts";

const descriptors: McpToolDescriptor[] = [
  { serverName: "github", toolName: "create_issue", inputSchema: { type: "object", properties: {} } },
  { serverName: "github", toolName: "list_issues", inputSchema: { type: "object", properties: {} } },
  { serverName: "notes", toolName: "save", inputSchema: { type: "object", properties: {} } },
];

function fakeRuntime(options: { failSave?: boolean } = {}) {
  const entries: SessionEntryInfo[] = [];
  const events: Array<{ type: string; payload: unknown }> = [];
  const registry = createToolRegistry();
  registerMcpTools(registry, { callTool: async () => ({ content: [] }) } as unknown as McpPort, descriptors);
  const runtime = {
    sessionId: "session",
    sessionPersisted: true,
    taskDisabledMcpServers: new Set<string>(),
    registry,
    rootTraceContext: { traceId: "trace" },
    sessionStore: {
      saveSessionEntry: async (entry: SessionEntryInfo) => {
        if (options.failSave) throw new Error("disk full");
        entries.push(entry);
      },
      sessionEntries: async (input: { type?: string }) => entries.filter((entry) => entry.type === input.type),
    },
    createEvent: (type: string, payload: unknown) => ({ type, payload }),
    appendEvent: async (event: { type: string; payload: unknown }) => {
      events.push(event);
    },
  };
  return { runtime: runtime as never, raw: runtime, entries, events };
}

test("turning a server off persists, records an event and hides that server's tools only", async () => {
  const { runtime, raw, entries, events } = fakeRuntime();
  assert.deepEqual(taskDisabledMcpToolNames.call(runtime), []);
  const now = await setTaskMcpServerEnabled.call(runtime, { server: "github", enabled: false });
  assert.deepEqual(now, ["github"]);
  assert.deepEqual(taskDisabledMcpToolNames.call(runtime).sort(), ["mcp__github__create_issue", "mcp__github__list_issues"]);
  assert.equal(entries.at(-1)?.type, SESSION_ENTRY_TASK_MCP_SERVERS);
  assert.deepEqual(entries.at(-1)?.data, { disabledServers: ["github"] });
  assert.deepEqual(events, [{ type: SessionEventType.TaskMcpServersChanged, payload: { disabledServers: ["github"] } }]);

  // Unchanged: nothing recorded.
  await setTaskMcpServerEnabled.call(runtime, { server: "github", enabled: false });
  assert.equal(events.length, 1);

  await setTaskMcpServerEnabled.call(runtime, { server: "notes", enabled: false });
  assert.deepEqual(getTaskDisabledMcpServers.call(runtime), ["github", "notes"]);
  await setTaskMcpServerEnabled.call(runtime, { server: "github", enabled: true });
  assert.deepEqual(getTaskDisabledMcpServers.call(runtime), ["notes"]);
  assert.deepEqual(taskDisabledMcpToolNames.call(runtime), ["mcp__notes__save"]);

  // Resume: a fresh runtime over the same store restores the latest set.
  raw.taskDisabledMcpServers = new Set();
  await restoreTaskMcpServers.call(runtime);
  assert.deepEqual(getTaskDisabledMcpServers.call(runtime), ["notes"]);
});

test("a failed save changes nothing; an empty name is refused", async () => {
  const { runtime, events } = fakeRuntime({ failSave: true });
  await assert.rejects(setTaskMcpServerEnabled.call(runtime, { server: "github", enabled: false }), /disk full/u);
  assert.deepEqual(getTaskDisabledMcpServers.call(runtime), []);
  assert.equal(events.length, 0);
  await assert.rejects(setTaskMcpServerEnabled.call(runtime, { server: "  ", enabled: false }), /connector name is required/u);
});

test("resources of a turned-off server can be neither listed nor read, checked on every call", async () => {
  const disabled = new Set<string>(["notes"]);
  const port = {
    listResources: async () => ({
      resources: [
        { serverName: "notes", uri: "notes://a", name: "a" },
        { serverName: "github", uri: "gh://b", name: "b" },
      ],
      templates: [],
      errors: [],
    }),
    readResource: async (request: { serverName: string; uri: string }) => ({ contents: [{ uri: request.uri, text: "x" }] }),
  } as unknown as McpPort;
  const scoped = excludeTaskDisabledMcpResources(port, (server) => disabled.has(server));
  const listing = await scoped.listResources!({}, {});
  assert.deepEqual(listing.resources.map((entry) => entry.serverName), ["github"]);
  await assert.rejects(scoped.readResource!({ serverName: "notes", uri: "notes://a" }, {}), /turned off for this task/u);
  await assert.rejects(scoped.listResources!({ serverName: "notes" }, {}), /turned off for this task/u);
  disabled.delete("notes");
  assert.ok(await scoped.readResource!({ serverName: "notes", uri: "notes://a" }, {}));
});
