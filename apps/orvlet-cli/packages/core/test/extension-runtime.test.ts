// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/extension-runtime.test.ts
// Extension tools and context in the runtime (specs/extensions.md): tools run through the executor
// with MCP-like approvals rated by the extension, the offered-tool gate applies, plan mode allows
// only read-rated tools, and context providers reach the user-context message (not in Minimal).
import assert from "node:assert/strict";
import test from "node:test";
import type { CollaborationMode, PermissionBrokerRequest, SessionId } from "@orvlet/contracts";
import { ContextBuilder } from "../src/context/builder.ts";
import { buildExtensionContextSection } from "../src/extensions/context.ts";
import { registerExtensionTools } from "../src/extensions/tool-entry.ts";
import type { ExtensionToolDefinition, ExtensionToolRating } from "../src/extensions/types.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

function definition(name: string, rating: ExtensionToolRating, calls: unknown[]): ExtensionToolDefinition {
  return {
    extensionId: "user:notes",
    extensionName: "notes",
    name,
    modelName: `ext__notes__${name}`,
    description: `Tool ${name}.`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    rating,
    timeoutMs: 10_000,
    invoke: async (input) => {
      calls.push(input);
      return name === "broken" ? { isError: true, content: "it broke" } : { isError: false, content: `result of ${name}` };
    },
  };
}

function harness(mode: CollaborationMode, decision: "allow" | "deny" = "allow") {
  const calls: unknown[] = [];
  const requests: PermissionBrokerRequest[] = [];
  const registry = createToolRegistry();
  const registered = registerExtensionTools(registry, [
    definition("search", "read", calls),
    definition("save", "write", calls),
    definition("run", "exec", calls),
    definition("broken", "read", calls),
  ]);
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return decision === "allow" ? { decision: "allow", reason: "ok" } : { decision: "deny", reason: "no" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "s" as SessionId,
    workingDirectory: "/work",
    workspaceRoot: "/work",
    mode,
  });
  const call = (name: string, offered: string[] = registered) =>
    executor.execute({ id: `call_${name}`, name, input: { q: "x" } }, { offeredToolNames: new Set(offered) });
  return { calls, requests, registered, call, registry };
}

test("extension tools are registered with their model names and rated risk", () => {
  const h = harness("build");
  assert.deepEqual(h.registered, ["ext__notes__search", "ext__notes__save", "ext__notes__run", "ext__notes__broken"]);
  const meta = (name: string) => h.registry.getMetadata(name)!;
  assert.deepEqual(
    ["search", "save", "run"].map((name) => {
      const m = meta(`ext__notes__${name}`);
      return [m.readOnly, m.riskLevel, m.sideEffectScope, m.needsApproval];
    }),
    [
      [true, "low", "none", true],
      [false, "medium", "workspace", true],
      [false, "high", "system", true],
    ],
  );
});

test("extension tools ask like MCP tools and a denial stops them", async () => {
  const allowed = harness("build");
  const result = await allowed.call("ext__notes__search");
  assert.equal(result.success, true);
  assert.equal(result.modelContent, "result of search");
  assert.equal(allowed.requests.length, 1, "even a read-rated extension tool asks");

  const denied = harness("build", "deny");
  const refused = await denied.call("ext__notes__save");
  assert.equal(refused.success, false);
  assert.equal(denied.calls.length, 0);

  const failing = await allowed.call("ext__notes__broken");
  assert.equal(failing.success, false);
  assert.match(String(failing.error?.message), /it broke/u);
});

test("the offered-tool gate and plan mode apply to extension tools", async () => {
  const h = harness("build");
  const refused = await h.call("ext__notes__save", ["ext__notes__search"]);
  assert.equal(refused.success, false);
  assert.equal(refused.error?.message, "Tool ext__notes__save is not available in this session.");
  assert.equal(h.requests.length, 0);

  const plan = harness("plan");
  assert.equal((await plan.call("ext__notes__search")).success, true, "plan mode allows read-rated tools");
  assert.equal((await plan.call("ext__notes__run")).success, false, "plan mode refuses exec-rated tools");
});

test("extension context is part of the user-context message except in Minimal", () => {
  const base = {
    workingDirectory: "/work",
    envInfo: { cwd: "/work", platform: "darwin", shell: "zsh", osVersion: "x", nodeVersion: "v24" },
    currentDate: "2026-09-25",
    extensionContext: "## user:notes (codename)\nProject codename: bluebird",
  };
  const text = (profile?: "full" | "compact" | "minimal") => {
    const result = new ContextBuilder({ ...base, ...(profile ? { promptProfile: profile } : {}) } as never).build();
    return JSON.stringify(result);
  };
  assert.match(text(), /# Extension context\\n## user:notes \(codename\)/u);
  assert.match(text("compact"), /Project codename: bluebird/u);
  assert.doesNotMatch(text("minimal"), /Project codename/u);
  assert.equal(buildExtensionContextSection("  "), null);
});
