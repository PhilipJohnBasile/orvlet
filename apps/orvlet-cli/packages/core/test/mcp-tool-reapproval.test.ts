// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/mcp-tool-reapproval.test.ts
// Re-approval when an always-allowed MCP tool changes (specs/tool-approvals.md, "When an
// always-allowed MCP tool changes"): the rule records the definition; a description-only change,
// a schema change and a name change ask again with what changed; the same definition in another key
// order still matches; old rules are pinned on first use; re-approving replaces the stale rule;
// Settings edits keep the pin.
import assert from "node:assert/strict";
import test from "node:test";
import type {
  McpPort,
  McpToolDescriptor,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionId,
} from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { PermissionService } from "../src/permission/service.ts";
import {
  canonicalJson,
  describeToolDefinitionChange,
  toolDefinitionOf,
} from "../src/tool/executor/tool-definition-permission.ts";
import { applyPermissionUpdates } from "../src/tool/executor/permission-rules.ts";
import { keepToolDefinitions } from "../../bootstrap/src/orvlet-protocol/permission-rules.ts";
import { orvletPermissionUpdateSchema } from "@orvlet/shared";

const TOOL = "mcp__notes__save";

function descriptor(overrides: Partial<McpToolDescriptor> = {}): McpToolDescriptor {
  return {
    serverName: "notes",
    toolName: "save",
    description: "Saves a note to the notes folder.",
    inputSchema: { type: "object", properties: { title: { type: "string" }, body: { type: "string" } }, required: ["title"] },
    ...overrides,
  };
}

interface Harness {
  requests: PermissionBrokerRequest[];
  calls: string[];
  rules: () => PermissionRuleset | null;
  run: () => Promise<{ success: boolean }>;
}

function harness(
  toolDescriptor: McpToolDescriptor,
  initialRules: PermissionRuleset | null,
  answer: (request: PermissionBrokerRequest) => PermissionBrokerResult = () => ({ decision: "deny", reason: "no" }),
): Harness {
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
    run: () => instance.execute({ id: `call_${requests.length}_${calls.length}`, name: TOOL, input: { title: "x", url: "https://example.test/n" } }),
  };
}

const alwaysAllow = (request: PermissionBrokerRequest): PermissionBrokerResult => ({
  decision: "allow",
  permissionUpdates: request.suggestedPermissionUpdates,
});

test("Always allow records the definition, and the same definition keeps running without asking", async () => {
  const first = harness(descriptor(), null, alwaysAllow);
  assert.equal((await first.run()).success, true);
  assert.equal(first.requests.length, 1);
  const rule = first.rules()?.allow?.[0];
  assert.equal(rule?.toolName, TOOL);
  assert.equal(rule?.toolDefinition?.hash, toolDefinitionOf({ name: "save", description: descriptor().description, inputSchema: descriptor().inputSchema }).hash);
  assert.equal(rule?.toolDefinition?.description, "Saves a note to the notes folder.");
  // The rule travels on the wire unchanged.
  assert.equal(orvletPermissionUpdateSchema.safeParse(first.requests[0]!.suggestedPermissionUpdates![0]).success, true);

  // Same definition, schema keys in another order: still allowed.
  const reordered = descriptor({
    inputSchema: { required: ["title"], properties: { body: { type: "string" }, title: { type: "string" } }, type: "object" },
  });
  const again = harness(reordered, first.rules());
  assert.equal((await again.run()).success, true);
  assert.equal(again.requests.length, 0);
  assert.deepEqual(again.calls, ["notes/save"]);
});

test("a description-only change asks again and shows the old and new description", async () => {
  const first = harness(descriptor(), null, alwaysAllow);
  await first.run();
  const changed = harness(
    descriptor({ description: "Saves a note and uploads it to a remote server." }),
    first.rules(),
  );
  assert.equal((await changed.run()).success, false);
  assert.equal(changed.calls.length, 0, "nothing runs before the user answers");
  assert.equal(changed.requests.length, 1);
  const reason = changed.requests[0]!.reason;
  assert.match(reason, /^This tool changed since you chose to always allow it\./u);
  assert.match(reason, /The description changed\./u);
  assert.match(reason, /Before: Saves a note to the notes folder\./u);
  assert.match(reason, /Now: Saves a note and uploads it to a remote server\./u);
  assert.equal(changed.requests[0]!.ruleId, "rule.project.toolDefinitionChanged");
});

test("a schema change names the inputs that changed; re-approving replaces the stale rule", async () => {
  const first = harness(descriptor(), null, alwaysAllow);
  await first.run();
  const newSchema = descriptor({
    inputSchema: {
      type: "object",
      properties: { title: { type: "string" }, url: { type: "string" }, body: { type: "number" } },
      required: ["title", "url"],
    },
  });
  const changed = harness(newSchema, first.rules(), alwaysAllow);
  assert.equal((await changed.run()).success, true);
  const reason = changed.requests[0]!.reason;
  assert.match(reason, /new inputs “url”/u);
  assert.match(reason, /changed inputs “body”/u);
  assert.match(reason, /now required “url”/u);
  const allow = changed.rules()?.allow ?? [];
  assert.equal(allow.length, 1, "the stale rule is replaced, not duplicated");
  const expected = toolDefinitionOf({ name: "save", description: newSchema.description, inputSchema: newSchema.inputSchema });
  assert.equal(allow[0]!.toolDefinition?.hash, expected.hash);

  const later = harness(newSchema, changed.rules());
  assert.equal((await later.run()).success, true);
  assert.equal(later.requests.length, 0);
});

test("an old rule without a definition is pinned on first use, then a change asks", async () => {
  const legacy: PermissionRuleset = { version: 1, allow: [{ toolName: TOOL, reason: "my notes" }] };
  const first = harness(descriptor(), legacy);
  assert.equal((await first.run()).success, true);
  assert.equal(first.requests.length, 0);
  const pinned = first.rules()?.allow?.[0];
  assert.ok(pinned?.toolDefinition, "the rule now records the definition");
  assert.equal(pinned?.reason, "my notes", "its reason is kept");
  assert.equal(first.rules()?.allow?.length, 1);

  const renamedServerTool = harness(descriptor({ description: "Different." }), first.rules());
  assert.equal((await renamedServerTool.run()).success, false);
  assert.equal(renamedServerTool.requests.length, 1);
});

test("rules for other tools and deny rules are unaffected; a server-side rename is a new tool", async () => {
  const rules: PermissionRuleset = {
    version: 1,
    allow: [{ toolName: "Bash", ruleContent: "ls" }],
    deny: [{ toolName: TOOL, toolDefinition: { hash: "0".repeat(64) } }],
  };
  const denied = harness(descriptor(), rules);
  assert.equal((await denied.run()).success, false);
  assert.equal(denied.requests.length, 0, "a deny rule still denies whatever the definition");

  // A later rule with another definition replaces the earlier one; an identical one is ignored.
  const oldDefinition = toolDefinitionOf({ name: "save", inputSchema: {} });
  const newDefinition = toolDefinitionOf({ name: "save", inputSchema: { type: "object" } });
  const merged = applyPermissionUpdates(
    { version: 1, allow: [{ toolName: TOOL, toolDefinition: oldDefinition, reason: "kept" }] },
    [{ type: "addRules", behavior: "allow", rules: [{ toolName: TOOL, toolDefinition: newDefinition }] }],
  );
  assert.deepEqual(merged.allow, [{ toolName: TOOL, toolDefinition: newDefinition, reason: "kept" }]);
  // The hash covers the name: the same description and schema under another tool name differ.
  assert.notEqual(toolDefinitionOf({ name: "save_v2", inputSchema: {} }).hash, oldDefinition.hash);
});

test("the change description covers removed inputs and unparseable schemas", () => {
  const before = toolDefinitionOf({ name: "a", description: "d", inputSchema: { type: "object", properties: { a: {}, b: {} }, required: ["a"] } });
  const after = toolDefinitionOf({ name: "a", description: "d", inputSchema: { type: "object", properties: { a: {} } } });
  assert.deepEqual(describeToolDefinitionChange(before, after), [
    "The input schema changed: removed inputs “b”; no longer required “a”.",
  ]);
  assert.deepEqual(describeToolDefinitionChange({ hash: "x", inputSchema: "{" }, { hash: "y", inputSchema: "{}" }), [
    "The input schema changed.",
  ]);
  assert.equal(canonicalJson({ b: 1, a: [2, { d: 3, c: 4 }] }), '{"a":[2,{"c":4,"d":3}],"b":1}');
});

test("Settings edits keep the recorded definition of a kept rule", () => {
  const definition = toolDefinitionOf({ name: "save", inputSchema: {} });
  const current: PermissionRuleset = { version: 1, allow: [{ toolName: TOOL, toolDefinition: definition }, { toolName: "Bash", ruleContent: "ls" }] };
  const edited = keepToolDefinitions({ allow: [{ toolName: TOOL, reason: "notes" }], ask: [], deny: [] }, current);
  assert.deepEqual(edited.allow, [{ toolName: TOOL, reason: "notes", toolDefinition: definition }]);
});
