// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/offered-tool-gate-adversarial.test.ts
// Adversarial checks of "Only offered tools run" (specs/tool-approvals.md): names a model might use
// to reach a tool it was not offered. Registry aliases count as their tool (and only as their
// tool), MCP names are exact (another casing is not the offered tool), and a hidden compatibility
// name never widens the offered set.
import assert from "node:assert/strict";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { resolveOfferedToolNames } from "../src/runtime/helpers/tool-search.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import type { ToolEntry } from "../src/tool/types.ts";

const OBJECT_SCHEMA = { type: "object", properties: {}, additionalProperties: true } as const;

function fakeTool(
  name: string,
  runs: string[],
  extra: { aliases?: string[]; metadata?: Record<string, unknown> } = {},
): ToolEntry {
  return {
    capability: `Fake ${name}`,
    ...(extra.aliases ? { aliases: extra.aliases } : {}),
    metadata: {
      ...extra.metadata,
      name,
      description: `Fake ${name} tool.`,
      readOnly: true,
      destructive: false,
      concurrentSafe: true,
      sideEffectScope: "none",
      riskLevel: "low",
      needsApproval: false,
    },
    inputSchema: OBJECT_SCHEMA,
    handler: async () => {
      runs.push(name);
      return { ok: true };
    },
  } as unknown as ToolEntry;
}

function harness() {
  const runs: string[] = [];
  const registry = createToolRegistry();
  registry.register(fakeTool("Read", runs));
  registry.register(fakeTool("TaskStop", runs, { aliases: ["KillShell"] }));
  registry.register(fakeTool("Agent", runs));
  registry.register(fakeTool("Task", runs, { metadata: { providerVisible: false, compatibilityAliasOf: "Agent" } }));
  registry.register(fakeTool("mcp__docs__search", runs));
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow", reason: "test" }) },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    mode: "yolo",
  });
  const call = (name: string, offered: Iterable<string>) =>
    executor.execute({ id: `call_${name}`, name, input: {} }, { offeredToolNames: new Set(offered) });
  return { runs, call };
}

test("a registry alias runs only when its own tool was offered", async () => {
  const { runs, call } = harness();
  const refused = await call("KillShell", ["Read"]);
  assert.equal(refused.success, false);
  assert.deepEqual(runs, []);
  const allowed = await call("KillShell", ["Read", "TaskStop"]);
  assert.equal(allowed.success, true);
  assert.deepEqual(runs, ["TaskStop"]);
});

test("an MCP tool name in another casing is not the offered tool and never runs", async () => {
  const { runs, call } = harness();
  for (const name of ["mcp__Docs__search", "MCP__docs__search", "mcp__docs__SEARCH", " mcp__docs__search"]) {
    const result = await call(name, ["mcp__docs__search"]);
    assert.equal(result.success, false, name);
  }
  assert.deepEqual(runs, []);
});

test("a hidden compatibility name cannot reach its tool unless that tool was offered", async () => {
  const { runs, call } = harness();
  // Offering the hidden name does not offer the tool it stands for; the name works only through
  // the target's own offer.
  assert.equal((await call("Task", ["Read"])).success, false);
  assert.equal((await call("Agent", ["Read", "Task"])).success, false);
  assert.deepEqual(runs, []);
  assert.equal((await call("Task", ["Agent"])).success, true);
  assert.deepEqual(runs, ["Task"]);
});

test("deferred tools never widen the offered set without ToolSearch, and hidden ones never do", () => {
  const deferred = [{ name: "mcp__docs__search" }, { name: "mcp__docs__delete" }];
  assert.deepEqual([...resolveOfferedToolNames([{ name: "Read" }], deferred)], ["Read"]);
  const withSearch = resolveOfferedToolNames(
    [{ name: "Read" }, { name: "ToolSearch" }],
    deferred,
    new Set(["mcp__docs__delete"]),
  );
  assert.ok(withSearch.has("mcp__docs__search"));
  assert.ok(!withSearch.has("mcp__docs__delete"));
});
