import assert from "node:assert/strict";
import { Writable } from "node:stream";
import { test } from "node:test";
import type { PermissionRuleset } from "@orvlet/contracts";
import { testLocalProjectPermissionRules } from "@orvlet/bootstrap";
import type { PermissionRuleTestResult } from "@orvlet/core";
import { projectIdFromDirectory } from "../../bootstrap/src/app/paths.ts";
import { describeCommandRuleTest, runExecpolicyCommand } from "../src/execpolicy-command.ts";
import { isLightCommandInvocation } from "../src/mcp-serve/invocation.ts";

function capture() {
  let value = "";
  const stream = new Writable({
    write(chunk, _encoding, callback) {
      value += chunk.toString();
      callback();
    },
  });
  return { stream, text: () => value };
}

const denyResult: PermissionRuleTestResult = {
  behavior: "deny",
  rule: { toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" },
  matchingRules: [{ toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" }],
};

test("execpolicy is a lightweight command and formats runtime decisions", () => {
  assert.equal(isLightCommandInvocation(["execpolicy", "check", "--", "npm install"]), true);
  assert.equal(
    describeCommandRuleTest(denyResult),
    "Denied by Bash(npm:*): use pnpm instead of npm",
  );
  assert.equal(
    describeCommandRuleTest({
      behavior: "ask",
      rule: { toolName: "Bash", ruleContent: "git push*" },
      matchingRules: [],
    }),
    "Asks: Bash(git push*)",
  );
  assert.equal(
    describeCommandRuleTest({ ...denyResult, rule: { toolName: "Bash", ruleContent: "sh deny.sh" }, failClosed: true }),
    "Denied by Bash(sh deny.sh). Orvlet cannot read every command this runs (such as a shell script file), so every deny and ask rule applies to it.",
  );
  assert.equal(
    describeCommandRuleTest({
      behavior: "allow",
      rule: { toolName: "Bash", ruleContent: "pnpm test:*" },
      matchingRules: [],
    }),
    "Allowed by Bash(pnpm test:*)",
  );
  assert.equal(
    describeCommandRuleTest({ behavior: "none", matchingRules: [] }),
    "No rule matches: the task's permission mode decides.",
  );
});

test("checks the joined command through the supplied local rule tester, without executing it", async () => {
  const stdout = capture();
  const stderr = capture();
  let checkedCommand = "";
  let checkedDirectory = "";
  const status = await runExecpolicyCommand(
    {
      argv: ["check", "--", "npm install", "&&", "git push"],
      stdout: stdout.stream,
      stderr: stderr.stream,
      env: {},
      cwd: "/workspace/example",
    },
    async (options) => {
      checkedCommand = options.command;
      checkedDirectory = options.workingDirectory;
      return denyResult;
    },
  );
  assert.equal(status, 0);
  assert.equal(checkedCommand, "npm install && git push");
  assert.equal(checkedDirectory, "/workspace/example");
  assert.equal(stdout.text(), "Denied by Bash(npm:*): use pnpm instead of npm\n");
  assert.equal(stderr.text(), "");
});

test("rejects incomplete syntax and does not query permission rules", async () => {
  const stdout = capture();
  const stderr = capture();
  let called = false;
  const status = await runExecpolicyCommand(
    { argv: ["check"], stdout: stdout.stream, stderr: stderr.stream, env: {}, cwd: "/repo" },
    async () => {
      called = true;
      return { behavior: "none", matchingRules: [] };
    },
  );
  assert.equal(status, 1);
  assert.equal(called, false);
  assert.equal(stdout.text(), "");
  assert.match(stderr.text(), /Usage: orvlet execpolicy check/u);
});

test("uses the same project permission key and core matcher as Settings", async () => {
  const directory = "/tmp/orvlet-execpolicy-project";
  const expectedProjectId = projectIdFromDirectory(directory);
  const ruleset = {
    version: 1,
    deny: [{ toolName: "Bash", ruleContent: "npm:*", reason: "use pnpm instead of npm" }],
    ask: [],
    allow: [],
  } as PermissionRuleset;
  let actualProjectId = "";
  const result = await testLocalProjectPermissionRules({
    command: "npm install && git push",
    workingDirectory: directory,
    sessionStore: {
      getProjectPermission: async (projectID) => {
        actualProjectId = String(projectID);
        return ruleset;
      },
    },
  });
  assert.equal(actualProjectId, String(expectedProjectId));
  assert.equal(result.behavior, "deny");
  assert.equal(result.rule?.reason, "use pnpm instead of npm");
});
