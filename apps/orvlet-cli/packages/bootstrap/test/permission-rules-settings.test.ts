// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/permission-rules-settings.test.ts
// Project permission rules in Settings (specs/tool-approvals.md, "Rule reasons and the rule tester"):
// read under the workspace's project id, update refused when the rules changed, other ruleset fields
// kept, invalid rules refused, the tester, and the secret-read options (no Full access, exact file).
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionRuleset, ProjectId } from "@orvlet/contracts";
import {
  getProjectPermissionRulesOp,
  testProjectPermissionRulesOp,
  updateProjectPermissionRulesOp,
} from "../src/orvlet-protocol/permission-rules.ts";
import { orvletPermissionRulesTestResultSchema } from "@orvlet/shared";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import { projectIdFromDirectory } from "../src/app/paths.ts";

const WORKSPACE = {
  workspacePath: "/work/app",
  workspaceKey: "/work/app",
};

function context(initial: PermissionRuleset | null) {
  const saved = new Map<string, PermissionRuleset>();
  if (initial) saved.set(projectIdFromDirectory(WORKSPACE.workspacePath), initial);
  const sessionStore = {
    getProjectPermission: async (projectID: ProjectId) => saved.get(projectID) ?? null,
    saveProjectPermission: async (input: { projectID: ProjectId; permission: PermissionRuleset }) => {
      saved.set(input.projectID, input.permission);
      return input.permission;
    },
  };
  return { context: { deps: { sessionStore } } as never, saved };
}

test("rules are read, updated with the digest they were based on, and other fields kept", async () => {
  const { context: ctx, saved } = context({
    version: 1,
    mode: "build",
    allow: [{ toolName: "Bash", ruleContent: "pnpm test:*" }],
  });
  const read = await getProjectPermissionRulesOp(ctx, { workspace: WORKSPACE });
  assert.deepEqual(read.rules, { allow: [{ toolName: "Bash", ruleContent: "pnpm test:*" }], ask: [], deny: [] });

  const updated = await updateProjectPermissionRulesOp(ctx, {
    workspace: WORKSPACE,
    expectedDigest: read.digest,
    rules: {
      ...read.rules,
      deny: [{ toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" }],
    },
  });
  assert.equal(updated.ok, true);
  const stored = saved.get(projectIdFromDirectory(WORKSPACE.workspacePath))!;
  assert.equal(stored.mode, "build");
  assert.deepEqual(stored.deny, [{ toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" }]);

  const stale = await updateProjectPermissionRulesOp(ctx, {
    workspace: WORKSPACE,
    expectedDigest: read.digest,
    rules: read.rules,
  });
  assert.deepEqual(stale, {
    ok: false,
    reason: "changed",
    message: "The rules changed since you opened them. Reload to see the current rules.",
  });
});

test("invalid rules are refused before anything is stored", async () => {
  const { context: ctx, saved } = context(null);
  const read = await getProjectPermissionRulesOp(ctx, { workspace: WORKSPACE });
  await assert.rejects(
    updateProjectPermissionRulesOp(ctx, {
      workspace: WORKSPACE,
      expectedDigest: read.digest,
      rules: { allow: [], ask: [], deny: [{ toolName: "Bash", reason: "x".repeat(301) }] },
    }),
  );
  await assert.rejects(
    updateProjectPermissionRulesOp(ctx, {
      workspace: WORKSPACE,
      expectedDigest: read.digest,
      rules: { allow: [], ask: [], deny: [{ toolName: " " }] },
    }),
  );
  assert.equal(saved.size, 0);
});

test("the tester names the rule and its reason", async () => {
  const { context: ctx } = context({
    version: 1,
    deny: [{ toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" }],
  });
  const result = await testProjectPermissionRulesOp(ctx, { workspace: WORKSPACE, command: "npm install x" });
  assert.deepEqual(result, {
    behavior: "deny",
    rule: { toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" },
    matchingRules: [{ toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" }],
  });
  const none = await testProjectPermissionRulesOp(ctx, { workspace: WORKSPACE, command: "pnpm i" });
  assert.equal(none.behavior, "none");
});

test("the tester marks a shell script as fail-closed and the result validates", async () => {
  const deny = { toolName: "Bash", ruleContent: "sh deny.sh" };
  const { context: ctx } = context({ version: 1, deny: [deny] });
  const result = await testProjectPermissionRulesOp(ctx, { workspace: WORKSPACE, command: "sh plan.sh" });
  assert.deepEqual(result, { behavior: "deny", rule: deny, matchingRules: [deny], failClosed: true });
  assert.deepEqual(orvletPermissionRulesTestResultSchema.parse(result), result);
});

test("the secret-read prompt offers Allow once, this file in this project, and Deny", () => {
  const options = buildProtocolPermissionOptions({
    toolName: "Read",
    input: { file_path: ".env" },
    optionsPolicy: "secret-read",
    suggestedPermissionUpdates: [
      { type: "addRules", behavior: "allow", rules: [{ toolName: "SecretRead", ruleContent: "/work/app/.env" }] },
    ],
  });
  assert.deepEqual(
    options.map((option) => option.name),
    ["Allow once", "Always allow reading this file in this project", "Deny"],
  );
  assert.deepEqual(options[1]!.response.permissionUpdates, [
    { type: "addRules", behavior: "allow", rules: [{ toolName: "SecretRead", ruleContent: "/work/app/.env" }] },
  ]);
});
