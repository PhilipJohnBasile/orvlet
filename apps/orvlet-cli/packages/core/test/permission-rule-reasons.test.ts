// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/permission-rule-reasons.test.ts
// Rule reasons and the rule tester (specs/tool-approvals.md): a deny rule's reason reaches the model,
// an ask rule's reason reaches the prompt, reasons survive rule updates, and the tester reports the
// deciding rule in deny → ask → allow order with the runtime's Bash rule policy.
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionBrokerRequest, PermissionRuleset, SessionId } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import { testCommandAgainstPermissionRules } from "../src/permission/rule-tester.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { applyPermissionUpdates } from "../src/tool/executor/permission-rules.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { resolveBashPermissionRulePolicy } from "../src/tool/handlers/bash-command-permission-policy.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { modelContentForToolResult } from "../src/runtime/helpers/tool-result.ts";

const RULES: PermissionRuleset = {
  version: 1,
  deny: [
    { toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" },
    { toolName: "Bash", ruleContent: "rm -rf:*" },
  ],
  ask: [{ toolName: "Bash", ruleContent: "git push:*", reason: "pushes are reviewed first" }],
  allow: [{ toolName: "Bash", ruleContent: "pnpm test:*" }],
};

function decide(command: string, rules: PermissionRuleset = RULES) {
  const input = { command };
  return new PermissionService().checkPermission(
    { toolName: "Bash", input, riskLevel: "high", mode: "build" },
    resolveRuntimePermissionCapability(bashToolEntry, input, { workspaceRoot: "/work", workingDirectory: "/work" }),
    rules,
    resolveBashPermissionRulePolicy(input),
  );
}

test("a deny rule with a reason tells the model why", () => {
  const result = decide("npm install left-pad");
  assert.equal(result.decision, "deny");
  assert.equal(result.ruleId, "rule.project.deny");
  assert.equal(result.reason, "Denied by your rule: use pnpm instead of npm");
  const chained = decide("echo hi && npm run build");
  assert.equal(chained.reason, "Denied by your rule: use pnpm instead of npm");
});

test("a deny rule without a reason keeps the generic text", () => {
  const result = decide("rm -rf build");
  assert.equal(result.decision, "deny");
  assert.equal(result.reason, "Tool Bash is denied by project permission rules");
});

test("an ask rule with a reason puts it in the prompt reason", () => {
  const result = decide("git push origin main");
  assert.equal(result.decision, "ask");
  assert.equal(result.reason, "Your rule asks first: pushes are reviewed first");
});

test("reasons survive rule updates and a duplicate keeps the first rule", () => {
  const next = applyPermissionUpdates(RULES, [
    { type: "addRules", behavior: "deny", rules: [{ toolName: "Bash", ruleContent: "npm:*" }] },
  ]);
  assert.deepEqual(next.deny?.[0], { toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" });
  assert.equal(next.deny?.length, 2);
});

test("the tester reports the deciding rule in deny, ask, allow order", () => {
  const denied = testCommandAgainstPermissionRules("npm install left-pad", RULES);
  assert.equal(denied.behavior, "deny");
  assert.deepEqual(denied.rule, RULES.deny![0]);
  const asked = testCommandAgainstPermissionRules("git push origin main", RULES);
  assert.equal(asked.behavior, "ask");
  assert.equal(asked.rule?.reason, "pushes are reviewed first");
  const allowed = testCommandAgainstPermissionRules("pnpm test --filter core", RULES);
  assert.equal(allowed.behavior, "allow");
  assert.deepEqual(allowed.rule, RULES.allow![0]);
  const both = testCommandAgainstPermissionRules("pnpm test && git push", RULES);
  assert.equal(both.behavior, "ask", "ask wins over allow like in the permission service");
  assert.equal(testCommandAgainstPermissionRules("make build", RULES).behavior, "none");
  assert.equal(testCommandAgainstPermissionRules("   ", RULES).behavior, "none");
  assert.equal(testCommandAgainstPermissionRules("npm test", null).behavior, "none");
});

test("an exact allow rule overrides a whole-tool ask rule, while a specific ask rule still wins", () => {
  const wholeToolAsk: PermissionRuleset = {
    version: 1,
    ask: [{ toolName: "Bash" }],
    allow: [{ toolName: "Bash", ruleContent: "cat notes.txt" }],
  };
  assert.equal(decide("cat notes.txt", wholeToolAsk).decision, "allow");
  assert.equal(decide("cat notes.txt", wholeToolAsk).ruleId, "rule.project.allow");
  assert.equal(testCommandAgainstPermissionRules("cat notes.txt", wholeToolAsk).behavior, "allow");
  assert.equal(decide("ls", wholeToolAsk).decision, "ask");
  assert.equal(testCommandAgainstPermissionRules("ls", wholeToolAsk).behavior, "ask");

  const specificAsk: PermissionRuleset = {
    version: 1,
    ask: [{ toolName: "Bash", ruleContent: "cat notes.txt" }],
    allow: [{ toolName: "Bash", ruleContent: "cat notes.txt" }],
  };
  assert.equal(decide("cat notes.txt", specificAsk).decision, "ask");
  assert.equal(testCommandAgainstPermissionRules("cat notes.txt", specificAsk).behavior, "ask");
});

test("the reason reaches the model as the tool result of the denied call", async () => {
  const registry = createToolRegistry();
  registry.register(bashToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return { decision: "deny" };
      },
    },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => RULES,
    } as never,
    workingDirectory: "/work",
    mode: "build",
  });
  const result = await executor.execute({ id: "call_1", name: "Bash", input: { command: "npm install" } });
  assert.equal(result.success, false);
  assert.equal(requests.length, 0, "a deny rule never asks");
  assert.match(String(modelContentForToolResult(result)), /Denied by your rule: use pnpm instead of npm/u);
});
