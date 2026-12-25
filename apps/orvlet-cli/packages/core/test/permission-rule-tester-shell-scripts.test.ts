// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/permission-rule-tester-shell-scripts.test.ts
// Shell scripts are opaque (specs/tool-approvals.md, "What deny and ask rules see"): a shell running
// a script file cannot be followed, so every deny and ask rule matches it, not only a rule naming
// that script. The tester marks such results `failClosed` and agrees with the permission service.
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionRuleset } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { testCommandAgainstPermissionRules } from "../src/permission/rule-tester.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { resolveBashPermissionRulePolicy } from "../src/tool/handlers/bash-command-permission-policy.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";

const DENY = { toolName: "Bash", ruleContent: "sh deny.sh" };
const ASK = { toolName: "Bash", ruleContent: "sh ask.sh" };
const RULES: PermissionRuleset = { version: 1, deny: [DENY], ask: [ASK] };

function decide(command: string, rules: PermissionRuleset) {
  const input = { command };
  return new PermissionService().checkPermission(
    { toolName: "Bash", input, riskLevel: "high", mode: "build" },
    resolveRuntimePermissionCapability(bashToolEntry, input, { workspaceRoot: "/work", workingDirectory: "/work" }),
    rules,
    resolveBashPermissionRulePolicy(input),
  );
}

test("a deny rule naming one script denies every script a shell runs", () => {
  for (const command of ["sh deny.sh", "sh plan.sh", "sh ask.sh", "bash plan.sh", "bash ./x.sh", "zsh -l run.zsh"]) {
    const result = testCommandAgainstPermissionRules(command, RULES);
    assert.equal(result.behavior, "deny", command);
    assert.deepEqual(result.rule, DENY, command);
    assert.equal(result.failClosed, true, command);
    assert.equal(decide(command, RULES).ruleId, "rule.project.deny", command);
  }
});

test("any deny rule denies a shell script, not only one naming a script", () => {
  const rules: PermissionRuleset = { version: 1, deny: [{ toolName: "Bash", ruleContent: "git push:*" }] };
  assert.equal(testCommandAgainstPermissionRules("sh plan.sh", rules).behavior, "deny");
  assert.equal(decide("sh plan.sh", rules).ruleId, "rule.project.deny");
});

test("without deny rules a shell script asks through any ask rule", () => {
  const rules: PermissionRuleset = { version: 1, ask: [ASK] };
  for (const command of ["sh ask.sh", "sh plan.sh"]) {
    const result = testCommandAgainstPermissionRules(command, rules);
    assert.equal(result.behavior, "ask", command);
    assert.equal(result.failClosed, true, command);
    assert.equal(decide(command, rules).ruleId, "rule.project.ask", command);
  }
});

test("lines the rules can follow are matched by name and are not marked fail-closed", () => {
  assert.deepEqual(testCommandAgainstPermissionRules("node plan.mjs", RULES), { behavior: "none", matchingRules: [] });
  assert.deepEqual(testCommandAgainstPermissionRules("sh -c 'echo hi'", RULES), { behavior: "none", matchingRules: [] });
  const named = testCommandAgainstPermissionRules("rm -rf x", { version: 1, deny: [{ toolName: "Bash", ruleContent: "rm:*" }] });
  assert.equal(named.behavior, "deny");
  assert.equal(named.failClosed, undefined);
});

test("an exact allow rule still allows its script when no deny or ask rule exists", () => {
  const rules: PermissionRuleset = { version: 1, allow: [{ toolName: "Bash", ruleContent: "sh plan.sh" }] };
  const allowed = testCommandAgainstPermissionRules("sh plan.sh", rules);
  assert.equal(allowed.behavior, "allow");
  assert.equal(allowed.failClosed, undefined);
  assert.equal(testCommandAgainstPermissionRules("sh other.sh", rules).behavior, "none");
  assert.equal(decide("sh plan.sh", rules).ruleId, "rule.project.allow");
});
