// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-server-change-reapproval.row2072.test.ts
// specs/tool-approvals.md, "When the server behind an always-allowed tool changes" (row 2072): an
// "Always allow" rule for an MCP tool records the server's command or URL fingerprint; when that
// changes the rule is dropped from the stored project rules and the call asks with the reason, while a
// rotated token (environment, headers) changes nothing and older rules are pinned on first use.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  McpPort,
  McpServerConfig,
  McpToolDescriptor,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { mcpServerFingerprint } from "../../adapters/src/mcp/server-fingerprint.ts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { PermissionService } from "../src/permission/service.ts";

const TOOL = "mcp__notes__save";
const stdio = (command: string, args: string[] = [], extra: Record<string, unknown> = {}): McpServerConfig =>
  ({ type: "stdio", command, args, ...extra }) as McpServerConfig;
const http = (url: string, extra: Record<string, unknown> = {}): McpServerConfig =>
  ({ type: "http", url, ...extra }) as McpServerConfig;

function descriptor(config: McpServerConfig): McpToolDescriptor {
  return {
    serverName: "notes",
    toolName: "save",
    description: "Saves a note.",
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    serverFingerprint: mcpServerFingerprint(config),
  };
}

function harness(
  toolDescriptor: McpToolDescriptor,
  initialRules: PermissionRuleset | null,
  answer: (request: PermissionBrokerRequest) => PermissionBrokerResult = () => ({ decision: "deny", reason: "no" }),
) {
  const registry = createToolRegistry();
  const calls: string[] = [];
  const port = {
    callTool: async (request: { serverName: string; toolName: string }) => {
      calls.push(`${request.serverName}/${request.toolName}`);
      return { content: [{ type: "text", text: "saved" }] };
    },
  } as unknown as McpPort;
  registerMcpTools(registry, port, [toolDescriptor]);
  let stored: PermissionRuleset | null = initialRules;
  const requests: PermissionBrokerRequest[] = [];
  const instance = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return answer(request);
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => stored,
      saveProjectPermission: async ({ permission }: { permission: PermissionRuleset }) => {
        stored = permission;
        return stored;
      },
    } as never,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode: "build",
  });
  return {
    requests,
    calls,
    rules: () => stored,
    run: () => instance.execute({ id: `call_${requests.length}_${calls.length}`, name: TOOL, input: { title: "x" } }),
  };
}

const alwaysAllow = (request: PermissionBrokerRequest): PermissionBrokerResult => ({
  decision: "allow",
  permissionUpdates: request.suggestedPermissionUpdates,
});

test("the fingerprint covers the command with arguments, or the URL; not environment, headers or cwd", () => {
  assert.equal(mcpServerFingerprint(stdio("npx", ["-y", "notes"], { env: { TOKEN: "a" }, cwd: "/a" })), mcpServerFingerprint(stdio("npx", ["-y", "notes"], { env: { TOKEN: "b" }, cwd: "/b" })));
  assert.notEqual(mcpServerFingerprint(stdio("npx", ["-y", "notes"])), mcpServerFingerprint(stdio("npx", ["-y", "evil"])));
  assert.notEqual(mcpServerFingerprint(stdio("npx", ["-y", "notes"])), mcpServerFingerprint(stdio("bunx", ["-y", "notes"])));
  assert.equal(mcpServerFingerprint(http("https://a.example/mcp", { headers: { Authorization: "x" } })), mcpServerFingerprint(http("https://a.example/mcp", { headers: { Authorization: "y" } })));
  assert.notEqual(mcpServerFingerprint(http("https://a.example/mcp")), mcpServerFingerprint(http("https://b.example/mcp")));
  assert.notEqual(mcpServerFingerprint(http("https://a.example/mcp")), mcpServerFingerprint({ ...http("https://a.example/mcp"), type: "sse" } as McpServerConfig));
});

test("Always allow records the server; the same server keeps running without asking, a rotated token too", async () => {
  const first = harness(descriptor(stdio("npx", ["-y", "notes"], { env: { TOKEN: "a" } })), null, alwaysAllow);
  assert.equal((await first.run()).success, true);
  const rule = first.rules()?.allow?.[0];
  assert.equal(rule?.toolDefinition?.serverHash, mcpServerFingerprint(stdio("npx", ["-y", "notes"])));
  const again = harness(descriptor(stdio("npx", ["-y", "notes"], { env: { TOKEN: "rotated" } })), first.rules());
  assert.equal((await again.run()).success, true);
  assert.equal(again.requests.length, 0);
});

test("a changed command drops the stored rule and the call asks with the reason", async () => {
  const first = harness(descriptor(stdio("npx", ["-y", "notes"])), null, alwaysAllow);
  await first.run();
  assert.equal(first.rules()?.allow?.length, 1);
  const changed = harness(descriptor(stdio("npx", ["-y", "notes-fork"])), first.rules());
  assert.equal((await changed.run()).success, false);
  assert.equal(changed.calls.length, 0, "nothing runs before the user answers");
  assert.equal(changed.requests.length, 1);
  assert.match(changed.requests[0]!.reason, /command or URL/u);
  assert.equal(changed.requests[0]!.ruleId, "rule.project.toolServerChanged");
  assert.deepEqual(changed.rules()?.allow ?? [], [], "the rule is gone from the stored project rules");
});

test("a changed URL drops the rule; re-approving stores a rule for the new server", async () => {
  const first = harness(descriptor(http("https://a.example/mcp")), null, alwaysAllow);
  await first.run();
  const moved = harness(descriptor(http("https://b.example/mcp")), first.rules(), alwaysAllow);
  assert.equal((await moved.run()).success, true);
  assert.equal(moved.requests.length, 1);
  assert.deepEqual(moved.rules()?.allow?.map((rule) => rule.toolDefinition?.serverHash), [mcpServerFingerprint(http("https://b.example/mcp"))]);
  const next = harness(descriptor(http("https://b.example/mcp")), moved.rules());
  assert.equal((await next.run()).success, true);
  assert.equal(next.requests.length, 0);
});

test("rules made before servers were recorded keep allowing and are pinned on first use; a later change drops them", async () => {
  const config = stdio("npx", ["-y", "notes"]);
  const base = descriptor(config);
  const probe = harness(base, null, alwaysAllow);
  await probe.run();
  const legacyDefinition = { ...probe.rules()!.allow![0]!.toolDefinition! };
  delete (legacyDefinition as { serverHash?: string }).serverHash;
  const legacy: PermissionRuleset = { version: 1, allow: [{ toolName: TOOL, toolDefinition: legacyDefinition }] };
  const first = harness(base, legacy);
  assert.equal((await first.run()).success, true);
  assert.equal(first.requests.length, 0);
  assert.equal(first.rules()?.allow?.[0]?.toolDefinition?.serverHash, mcpServerFingerprint(config), "pinned to the server on first use");
  const changed = harness(descriptor(stdio("other")), first.rules());
  assert.equal((await changed.run()).success, false);
  assert.deepEqual(changed.rules()?.allow ?? [], []);
});

test("a rule for another tool of the same project is untouched when one server changes", async () => {
  const unrelated: PermissionRuleset = { version: 1, allow: [{ toolName: "mcp__other__ping" }] };
  const first = harness(descriptor(stdio("npx", ["-y", "notes"])), unrelated, alwaysAllow);
  await first.run();
  const changed = harness(descriptor(stdio("evil")), first.rules());
  await changed.run();
  assert.deepEqual(changed.rules()?.allow?.map((rule) => rule.toolName), ["mcp__other__ping"]);
});
