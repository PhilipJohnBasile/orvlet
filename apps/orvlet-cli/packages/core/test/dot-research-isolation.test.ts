// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/dot-research-isolation.test.ts
// specs/dots.md "Read-only enforcement": under a read-only profile secret files are denied even
// with an allow rule; a read-only session schedules no memory extraction or consolidation; the
// profile can hide built-in MCP servers; extension tools are not registered.
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionDecisionResult } from "../src/permission/service.ts";
import {
  applyReadOnlyProfileSecretDeny,
  READ_ONLY_PROFILE_SECRET_RULE_ID,
  resolveSecretReadTargets,
  uncoveredSecretPaths,
} from "../src/tool/executor/secret-file-permission.ts";
import { scheduleProjectMemoryExtraction } from "../src/runtime/helpers/project-memory-extraction.ts";
import { runDueMemoryConsolidation } from "../src/runtime/helpers/project-memory-context.ts";
import { profileBuiltInServers, resolveProfileMcpServerScope } from "../src/mcp/profile-server-scope.ts";
import { registerRuntimeExtensionTools } from "../src/runtime/helpers/runtime-tools.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

const deps = { fileSystemPort: undefined, getWorkingDirectory: () => "/Users/me/.orvlet/dot/research" } as never;
const allowed: PermissionDecisionResult = {
  decision: "allow",
  allowed: true,
  escalated: false,
  mode: "build",
  ruleId: "mode.build.readOnly",
  riskLevel: "low",
};

test("a read-only profile denies reading secret files, even when a project rule allows the read", async () => {
  const cases: Array<[string, unknown]> = [
    ["Bash", { command: "cat ~/.ssh/id_rsa" }],
    ["Bash", { command: "head -5 .env" }],
    ["Read", { file_path: "/Users/me/.aws/credentials" }],
    ["Grep", { pattern: "KEY", path: "/Users/me/project/.env" }],
  ];
  for (const [toolName, input] of cases) {
    const targets = await resolveSecretReadTargets(deps, toolName, input);
    assert.ok(targets.paths.length > 0, `${toolName} ${JSON.stringify(input)} names a secret file`);
    // An allow rule for the file would silence the prompt for a normal task ...
    const rules = { allow: targets.paths.map((path) => ({ toolName: "SecretRead", ruleContent: path })) } as never;
    assert.deepEqual(uncoveredSecretPaths(targets, rules), []);
    // ... but under a read-only profile the call is denied anyway.
    const decision = applyReadOnlyProfileSecretDeny(allowed, targets, "Juniper research");
    assert.equal(decision.decision, "deny");
    assert.equal(decision.ruleId, READ_ONLY_PROFILE_SECRET_RULE_ID);
    assert.equal(decision.reason, "The Juniper research profile never reads files that may contain secrets.");
  }
  // Without a read-only profile the existing prompt path is unchanged, and ordinary reads pass.
  const secret = await resolveSecretReadTargets(deps, "Bash", { command: "cat ~/.ssh/id_rsa" });
  assert.equal(applyReadOnlyProfileSecretDeny(allowed, secret, undefined).decision, "allow");
  const plain = await resolveSecretReadTargets(deps, "Bash", { command: "cat notes.md" });
  assert.equal(applyReadOnlyProfileSecretDeny(allowed, plain, "Juniper research").decision, "allow");
});

function trap(label: string) {
  return new Proxy({}, { get: () => { throw new Error(`${label} was touched`); } });
}

test("a read-only session schedules no memory extraction and runs no consolidation", async () => {
  const runtime = {
    shuttingDown: false,
    config: { memory: {}, agentProfile: { id: "dot-research", name: "Juniper research", instructions: "", readOnly: true } },
    get sessionStore() {
      throw new Error("sessionStore was touched");
    },
    get fileSystemPort() {
      return trap("fileSystemPort");
    },
    isRemoteWorkspace: () => false,
    workspaceRoot: "/Users/me/.orvlet/dot/research",
  };
  assert.doesNotThrow(() => scheduleProjectMemoryExtraction(runtime as never, { model: {} as never, traceContext: {} as never }));
  await runDueMemoryConsolidation(runtime as never, "/Users/me/.orvlet/cli/memories/x/memory");
});

test("a profile hides the built-in servers it names and never adds one", () => {
  const builtIns = ["node_repl", "apple_data"];
  assert.deepEqual(profileBuiltInServers(builtIns, ["node_repl", "apple_data"]), []);
  assert.deepEqual(profileBuiltInServers(builtIns, ["node_repl"]), ["apple_data"]);
  assert.deepEqual(profileBuiltInServers(builtIns, undefined), builtIns);
  assert.deepEqual(profileBuiltInServers(["node_repl"], ["apple_data", "extra"]), ["node_repl"]);
  const scope = resolveProfileMcpServerScope([], profileBuiltInServers(builtIns, ["node_repl", "apple_data"]));
  assert.equal(scope?.has("apple_data"), false);
  assert.equal(scope?.has("my-mail-server"), false);
});

test("extension tools are not registered when the profile turns them off", () => {
  const extensionPort = {
    tools: () => [
      {
        extensionId: "x",
        extensionName: "x",
        name: "lookup",
        modelName: "ext__x__lookup",
        description: "Looks something up",
        inputSchema: { type: "object", properties: {} },
        rating: "read",
        timeoutMs: 1000,
        invoke: async () => ({ content: "" }),
      },
    ],
  };
  const runtimeWith = (agentProfile: Record<string, unknown> | undefined) => ({
    config: { taskType: "main", ...(agentProfile ? { agentProfile } : {}) },
    registry: createToolRegistry(),
    cachedTools: [],
  });
  const research = runtimeWith({ id: "dot-research", name: "Juniper research", instructions: "", readOnly: true, extensionTools: false });
  registerRuntimeExtensionTools(research as never, { extensionPort } as never);
  assert.equal(research.registry.has("ext__x__lookup"), false);
  // A read-rated extension tool would otherwise be offered, even to a read-only profile.
  const reviewer = runtimeWith({ id: "reviewer", name: "Reviewer", instructions: "", readOnly: true });
  registerRuntimeExtensionTools(reviewer as never, { extensionPort } as never);
  assert.equal(reviewer.registry.has("ext__x__lookup"), true);
});
