// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/approval-scope.test.ts
// Editable approval scope (specs/tool-approvals.md, "Editable approval scope"): the preview matcher
// agrees with the permission service for every preset and sample call, so a saved rule never allows
// more than the preview showed; validation refuses risky widening; the executor stores exactly the
// displayed pattern; allow rules never match a path through a written `..` form.
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionBrokerResult, PermissionRuleset } from "@orvlet/contracts";
import { PermissionService } from "../src/permission/service.ts";
import {
  approvalScopeSupport,
  matchApprovalScope,
  previewApprovalScope,
  suggestApprovalScopes,
  validateApprovalScope,
} from "../src/permission/approval-scope.ts";
import { applyEditedApprovalScope } from "../src/tool/executor/approval-scope-answer.ts";
import { resolveRuntimePermissionCapability } from "../src/tool/executor/permission-capability.ts";
import { resolveBashPermissionRulePolicy } from "../src/tool/handlers/bash-command-permission-policy.ts";
import { bashToolEntry } from "../src/tool/handlers/bash.ts";
import { editToolEntry } from "../src/tool/handlers/edit.ts";
import { readToolEntry } from "../src/tool/handlers/read.ts";
import { webFetchToolEntry } from "../src/tool/handlers/webfetch.ts";

const WD = "/repo";

/** The permission service's decision for one call under one allow rule, in Build mode. */
function serviceAllows(toolName: string, input: unknown, ruleContent: string): boolean {
  const entry =
    toolName === "Bash" ? bashToolEntry : toolName === "Read" ? readToolEntry : toolName === "WebFetch" ? webFetchToolEntry : editToolEntry;
  const rules: PermissionRuleset = { version: 1, allow: [{ toolName, ruleContent }] };
  const decision = new PermissionService().checkPermission(
    { toolName, input, riskLevel: entry.metadata.riskLevel, mode: "build", workingDirectory: WD },
    resolveRuntimePermissionCapability(entry, input, { workspaceRoot: WD, workingDirectory: WD }),
    rules,
    toolName === "Bash" ? resolveBashPermissionRulePolicy(input) : undefined,
  );
  return decision.ruleId === "rule.project.allow";
}

const BASH_CALLS = [
  "npm test -- foo",
  "npm test",
  "npm test -- bar --watch",
  "npm run build",
  "npm test -- foo && rm -rf /",
  "npm test -- foo; curl evil.example",
  "npm test -- $(whoami)",
  "echo hi && npm test -- baz",
  "npm testing",
  "pnpm test -- foo",
  "npm test -- foo > out.txt",
];
const BASH_PATTERNS = ["npm test -- foo", "npm test *", "npm test:*", "npm *", "npm:*", "npm test -- *"];

test("the Bash preview matcher agrees with the permission service (no widening)", () => {
  for (const pattern of BASH_PATTERNS) {
    for (const command of BASH_CALLS) {
      const input = { command };
      assert.equal(
        matchApprovalScope({ toolName: "Bash", input, ruleContent: pattern, workingDirectory: WD }),
        serviceAllows("Bash", input, pattern),
        `${pattern} vs ${command}`,
      );
    }
  }
  // The headline example: `npm test *` covers other test arguments, not other scripts or chains.
  const scope = (command: string) => matchApprovalScope({ toolName: "Bash", input: { command }, ruleContent: "npm test *" });
  assert.equal(scope("npm test -- foo"), true);
  assert.equal(scope("npm test -- bar"), true);
  assert.equal(scope("npm run build"), false);
  assert.equal(scope("npm test -- foo && rm -rf /"), false);
  assert.equal(scope("npm test -- foo > out.txt"), false);
});

const FILE_CALLS = [
  "/repo/src/a.ts",
  "src/a.ts",
  "./src/b/c.ts",
  "/repo/lib/a.ts",
  "src/../../etc/passwd",
  "/repo/src/../../etc/passwd",
  "/etc/passwd",
  "/repo/srcx/a.ts",
];
const FILE_PATTERNS = ["/repo/src/a.ts", "/repo/src/*", "/repo/*", "src/a.ts"];

test("the file path preview matcher agrees with the permission service", () => {
  for (const toolName of ["Read", "Edit"]) {
    for (const pattern of FILE_PATTERNS) {
      for (const path of FILE_CALLS) {
        const input = { file_path: path };
        assert.equal(
          matchApprovalScope({ toolName, input, ruleContent: pattern, workingDirectory: WD }),
          serviceAllows(toolName, input, pattern),
          `${toolName} ${pattern} vs ${path}`,
        );
      }
    }
  }
});

test("allow rules never match a written path with .. segments", () => {
  for (const path of ["src/../../etc/passwd", "/repo/src/../../etc/passwd"]) {
    assert.equal(serviceAllows("Read", { file_path: path }, "/repo/src/*"), false, path);
    assert.equal(serviceAllows("Read", { file_path: path }, "/repo/*"), false, path);
  }
  // Normalized forms still match: sub/../a.ts inside the folder is /repo/a.ts.
  assert.equal(serviceAllows("Read", { file_path: "sub/../a.ts" }, "/repo/a.ts"), true);
});

test("the WebFetch preview matcher agrees with the permission service", () => {
  const calls = ["https://api.example.com/x", "https://example.com/", "https://evil.com/?q=example.com", "https://a.b.example.com"];
  for (const pattern of ["domain:api.example.com", "domain:*.example.com", "domain:example.com"]) {
    for (const url of calls) {
      const input = { url };
      assert.equal(
        matchApprovalScope({ toolName: "WebFetch", input, ruleContent: pattern }),
        serviceAllows("WebFetch", input, pattern),
        `${pattern} vs ${url}`,
      );
    }
  }
});

test("presets are valid, match the current call and agree with the service", () => {
  const bash = { toolName: "Bash", input: { command: "npm test -- foo" }, workingDirectory: WD, riskLevel: "high" };
  const presets = suggestApprovalScopes(bash);
  assert.deepEqual(presets.slice(0, 1), ["npm test -- foo"]);
  assert.ok(presets.includes("npm test *"), presets.join(" | "));
  for (const preset of presets) {
    assert.equal(serviceAllows("Bash", bash.input, preset), true, preset);
  }
  const file = { toolName: "Edit", input: { file_path: "src/app/a.ts" }, workingDirectory: WD, riskLevel: "medium" };
  assert.deepEqual(suggestApprovalScopes(file), ["/repo/src/app/a.ts", "/repo/src/app/*", "/repo/src/*", "/repo/*"]);
  const web = { toolName: "WebFetch", input: { url: "https://api.example.com/v1" }, riskLevel: "medium" };
  assert.deepEqual(suggestApprovalScopes(web), ["domain:api.example.com", "domain:*.example.com"]);
});

test("validation refuses risky or unrelated patterns", () => {
  const bash = (command: string, ruleContent: string) =>
    validateApprovalScope({ toolName: "Bash", input: { command }, ruleContent, riskLevel: "high", workingDirectory: WD });
  assert.equal(bash("npm test -- foo", "npm test *").ok, true);
  assert.equal(bash("npm test -- foo", "* test *").ok, false);
  assert.equal(bash("npm test -- foo", "npm run *").ok, false, "must match the current call");
  assert.equal(bash("rm -rf build", "rm *").ok, false, "wildcards after rm are refused");
  assert.equal(bash("sudo npm test", "sudo *").ok, false);
  assert.equal(bash("bash -c 'x'", "bash:*").ok, false);
  assert.equal(bash("rm -rf build", "rm -rf build").ok, true, "the exact command is always allowed");
  assert.equal(bash("npm test && echo ok", "npm test && *").ok, false, "no shell operators");
  assert.equal(bash("npm test -- foo", " npm test *").ok, false);
  assert.equal(bash("npm test -- foo", "npm test *\nrm *").ok, false);
  const path = (file_path: string, ruleContent: string) =>
    validateApprovalScope({ toolName: "Edit", input: { file_path }, ruleContent, riskLevel: "medium", workingDirectory: WD });
  assert.equal(path("src/a.ts", "/repo/src/*").ok, true);
  assert.equal(path("src/a.ts", "src/*").ok, false, "folder rules must be absolute");
  assert.equal(path("src/a.ts", "/*").ok, false, "never outside the project folder");
  assert.equal(path("src/a.ts", "/re*").ok, false);
  assert.equal(path("src/a.ts", "~/repo/src/a.ts").ok, false);
  assert.equal(path("src/a.ts", "/repo/src/../src/a.ts").ok, false);
  const web = (url: string, ruleContent: string) =>
    validateApprovalScope({ toolName: "WebFetch", input: { url }, ruleContent, riskLevel: "medium" });
  assert.equal(web("https://api.example.com", "domain:*.example.com").ok, true);
  assert.equal(web("https://api.example.com", "domain:*.com").ok, false);
  assert.equal(web("https://api.example.com", "domain:*").ok, false);
});

test("security-sensitive and Full-access-class requests are not editable", () => {
  const base = { toolName: "Bash", input: { command: "npm test" }, riskLevel: "high" };
  assert.equal(approvalScopeSupport(base).editable, true);
  for (const optionsPolicy of ["secret-read", "network-access", "no-always-allow", "session-always-allow"]) {
    assert.equal(approvalScopeSupport({ ...base, optionsPolicy }).editable, false, optionsPolicy);
  }
  assert.equal(approvalScopeSupport({ ...base, input: { command: "npm test", dangerouslyDisableSandbox: true } }).editable, false);
  assert.equal(approvalScopeSupport({ ...base, fromOtherAgent: true }).editable, false);
  assert.equal(approvalScopeSupport({ ...base, riskLevel: "critical" }).editable, false);
  assert.equal(approvalScopeSupport({ toolName: "mcp__x__y", input: {}, riskLevel: "low" }).editable, false);
  assert.equal(approvalScopeSupport({ toolName: "Edit", input: { file_path: "a" }, riskLevel: "high" }).editable, false);
});

test("the preview reports validity, the current call and recent calls", () => {
  const preview = previewApprovalScope({
    toolName: "Bash",
    input: { command: "npm test -- foo" },
    ruleContent: "npm test *",
    riskLevel: "high",
    workingDirectory: WD,
    recentInputs: [{ command: "npm test -- bar" }, { command: "npm run lint" }, { command: "npm test -- x | tee log" }],
  });
  assert.equal(preview.valid, true);
  assert.equal(preview.matchesCurrent, true);
  assert.deepEqual(preview.recentMatches, [true, false, false]);
  const invalid = previewApprovalScope({
    toolName: "Bash",
    input: { command: "npm test -- foo" },
    ruleContent: "npm run *",
    riskLevel: "high",
    recentInputs: [{ command: "npm run lint" }],
  });
  assert.equal(invalid.valid, false);
  assert.deepEqual(invalid.recentMatches, [false], "an invalid pattern shows no matches");
});

test("the executor stores exactly the displayed pattern, or nothing", () => {
  const allowAlways: PermissionBrokerResult = {
    decision: "allow",
    reason: "Approved for this project",
    permissionUpdates: [{ type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "npm test:*" }] }],
    approvalScope: { ruleContent: "npm test *" },
  };
  const request = { toolName: "Bash", input: { command: "npm test -- foo" }, workingDirectory: WD, riskLevel: "high" };
  const saved = applyEditedApprovalScope(allowAlways, request);
  assert.deepEqual(saved.permissionUpdates, [
    { type: "addRules", behavior: "allow", rules: [{ toolName: "Bash", ruleContent: "npm test *" }] },
  ]);
  assert.equal("approvalScope" in saved, false);
  const refused = applyEditedApprovalScope({ ...allowAlways, approvalScope: { ruleContent: "npm *" } }, {
    ...request,
    input: { command: "npm test -- foo", dangerouslyDisableSandbox: true },
  });
  assert.equal(refused.permissionUpdates, undefined, "not editable: nothing is stored");
  assert.equal(refused.decision, "allow");
  assert.match(refused.reason ?? "", /^Approved once; the edited rule was not saved/);
  const secret = applyEditedApprovalScope(allowAlways, { ...request, optionsPolicy: "secret-read" });
  assert.equal(secret.permissionUpdates, undefined);
  const once: PermissionBrokerResult = { decision: "allow", reason: "Approved once", approvalScope: { ruleContent: "npm *" } };
  assert.deepEqual(applyEditedApprovalScope(once, request), { decision: "allow", reason: "Approved once" });
  const denied: PermissionBrokerResult = { decision: "deny", reason: "no", approvalScope: { ruleContent: "npm *" } };
  assert.deepEqual(applyEditedApprovalScope(denied, request), { decision: "deny", reason: "no" });
});
