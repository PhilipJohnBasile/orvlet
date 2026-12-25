// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/permissionRulesSettings.test.ts
// specs/tool-approvals.md: the secret-file prompt's plain-English title, the permission rules page
// helpers (add, remove, validation) and the tester's result line.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import {
  SECRET_READ_PERMISSION_REASON,
  classifyPermissionReason,
  describePermissionRequest,
  formatPermissionTitle,
} from "../src/lib/permissionPresentation.js";
import {
  addPermissionRule,
  describePermissionRule,
  describePermissionRuleTest,
  removePermissionRule,
} from "../src/settings/permissionRulesModel.js";
import { SECRET_READ_REASON } from "../../../apps/orvlet-cli/packages/core/src/permission/secret-files.js";

const messages = enUS as Record<string, string>;
function format(descriptor: { id: string }, values?: Record<string, string | number>): string {
  let text = messages[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replace(`{${key}}`, String(value));
  return text;
}

test("the UI recognizes exactly the runtime's secret-read reason", () => {
  assert.equal(SECRET_READ_PERMISSION_REASON, SECRET_READ_REASON);
});

test("a secret read says so plainly and shows the file or command", () => {
  const read = describePermissionRequest({
    toolName: "Read",
    input: { file_path: "/repo/.env" },
    reason: SECRET_READ_PERMISSION_REASON,
  });
  assert.equal(read.category, "secretRead");
  assert.equal(formatPermissionTitle(read, format), "Allow Orvlet to read a file that may contain secrets?");
  assert.deepEqual(read.targets.map((target) => target.value), ["/repo/.env"]);
  assert.match(format(read.risk), /sent to the model/u);

  const shell = describePermissionRequest({
    toolName: "Bash",
    input: { command: "cat .env | head" },
    reason: SECRET_READ_PERMISSION_REASON,
  });
  assert.equal(shell.category, "secretRead");
  assert.deepEqual(shell.targets.map((target) => target.value), ["cat .env | head"]);

  const plain = describePermissionRequest({ toolName: "Read", input: { file_path: "/repo/a.ts" } });
  assert.equal(plain.category, "fileRead");
  assert.deepEqual(classifyPermissionReason(SECRET_READ_PERMISSION_REASON), { kind: "hide" });
  assert.deepEqual(classifyPermissionReason("Your rule asks first: pushes are reviewed first"), {
    kind: "text",
    text: "Your rule asks first: pushes are reviewed first",
  });
});

test("rules are added with a trimmed reason, duplicates and bad input refused, and removed", () => {
  const empty = { allow: [], ask: [], deny: [] };
  const added = addPermissionRule(empty, {
    behavior: "deny",
    toolName: " Bash ",
    ruleContent: " npm:* ",
    reason: "  use pnpm   instead of npm ",
  });
  assert.ok(added.ok);
  assert.deepEqual(added.rules.deny, [{ toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" }]);
  const duplicate = addPermissionRule(added.rules, {
    behavior: "deny",
    toolName: "Bash",
    ruleContent: "npm:*",
    reason: "",
  });
  assert.deepEqual(duplicate, { ok: false, error: "This rule already exists." });
  assert.equal(addPermissionRule(empty, { behavior: "ask", toolName: "", ruleContent: "", reason: "" }).ok, false);
  assert.equal(
    addPermissionRule(empty, { behavior: "ask", toolName: "Bash(npm:*)", ruleContent: "", reason: "" }).ok,
    false,
  );
  assert.equal(
    addPermissionRule(empty, { behavior: "ask", toolName: "Bash", ruleContent: "", reason: "x".repeat(301) }).ok,
    false,
  );
  assert.deepEqual(removePermissionRule(added.rules, "deny", 0), empty);
});

test("rule labels and tester lines", () => {
  assert.equal(describePermissionRule({ toolName: "Bash", ruleContent: "npm:*" }), "Bash(npm:*)");
  assert.equal(describePermissionRule({ toolName: "Read" }), "Read");
  assert.equal(
    describePermissionRule({ toolName: "SecretRead", ruleContent: "/repo/.env" }),
    "Read secret file: /repo/.env",
  );
  assert.equal(
    describePermissionRuleTest({
      behavior: "deny",
      rule: { toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" },
      matchingRules: [],
    }),
    "Denied by Bash(npm:*): use pnpm instead of npm",
  );
  assert.equal(
    describePermissionRuleTest({ behavior: "ask", rule: { toolName: "Bash", ruleContent: "git push*" }, matchingRules: [] }),
    "Asks: Bash(git push*)",
  );
  assert.equal(
    describePermissionRuleTest({ behavior: "allow", rule: { toolName: "Bash", ruleContent: "pnpm test:*" }, matchingRules: [] }),
    "Allowed by Bash(pnpm test:*)",
  );
  assert.equal(
    describePermissionRuleTest({ behavior: "none", matchingRules: [] }),
    "No rule matches: the task's permission mode decides.",
  );  assert.equal(
    describePermissionRuleTest({
      behavior: "deny",
      rule: { toolName: "Bash", ruleContent: "sh deny.sh" },
      matchingRules: [],
      failClosed: true,
    }),
    "Denied by Bash(sh deny.sh). Orvlet cannot read every command this runs (such as a shell script file), so every deny and ask rule applies to it.",
  );
});
