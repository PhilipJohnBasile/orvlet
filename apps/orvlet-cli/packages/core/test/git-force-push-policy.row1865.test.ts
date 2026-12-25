// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/git-force-push-policy.row1865.test.ts
// Settings → Git → Allow the agent to force-push (specs/git-agent-policy.md, "Force pushes"; ledger row 1865):
// command detection, the policy gate, and a real tool executor that refuses before asking for approval.
import assert from "node:assert/strict";
import test from "node:test";
import { commandForcePushes, gitForcePushRefusal, GIT_FORCE_PUSH_REFUSAL } from "../src/tool/git-force-push-policy.ts";
import { gitPolicyExecutor } from "./git-policy-executor.harness.ts";

const FORCED = [
  "git push --force",
  "git push -f origin main",
  "git push origin main --force-with-lease",
  "git push --force-with-lease=main:abc123 origin main",
  "git push --force-if-includes origin main",
  "git push origin +main",
  "git push origin +HEAD:refs/heads/topic",
  "git push -uf origin topic",
  "git push --mirror backup",
  "git -C ../other push -f",
  "git -c user.name=x push -f",
  "cd repo && git add -A && git commit -m x && git push -f origin HEAD",
  "git fetch; git push --force",
  "env GIT_SSH_COMMAND=ssh git push -f",
  "sudo git push -f",
  "/usr/bin/git push -f",
  "sh -c 'git push -f origin main'",
  "bash -lc \"git push origin +main\"",
  "eval 'git push --force'",
  "echo origin | xargs git push -f",
  "git push -f origin $(git branch --show-current)",
  "git push origin main -f 'unterminated",
];
const ALLOWED = [
  "git push",
  "git push origin main",
  "git push -u origin topic",
  "git push --set-upstream origin topic",
  "git push --tags",
  "git push --delete origin topic",
  "git pull --force",
  "git fetch -f origin",
  "git commit -m 'git push -f is discussed here'",
  "echo git push -f",
  "git status && git log --oneline",
  "git push origin feature/force-push-docs",
  "git push origin main # not forced",
];

test("force pushes are recognised however they are spelled", () => {
  for (const command of FORCED) assert.equal(commandForcePushes(command), true, command);
});

test("ordinary pushes and other force flags are left alone", () => {
  for (const command of ALLOWED) assert.equal(commandForcePushes(command), false, command);
});

test("the policy gate covers Bash, terminal start and terminal input, and only when force pushes are off", () => {
  const off = { allowForcePush: false };
  assert.equal(gitForcePushRefusal(off, "Bash", { command: "git push -f" }), GIT_FORCE_PUSH_REFUSAL);
  assert.equal(gitForcePushRefusal(off, "TerminalStart", { command: "git push --force" }), GIT_FORCE_PUSH_REFUSAL);
  assert.equal(gitForcePushRefusal(off, "TerminalWrite", { terminal_id: "t", input: "ls\ngit push -f origin main" }), GIT_FORCE_PUSH_REFUSAL);
  assert.equal(gitForcePushRefusal(off, "TerminalWrite", { terminal_id: "t", input: "git push origin main" }), undefined);
  assert.equal(gitForcePushRefusal(off, "Read", { command: "git push -f" }), undefined, "other tools are not commands");
  assert.equal(gitForcePushRefusal({ allowForcePush: true }, "Bash", { command: "git push -f" }), undefined);
  assert.equal(gitForcePushRefusal(undefined, "Bash", { command: "git push -f" }), undefined, "no Host policy, no restriction");
  assert.equal(gitForcePushRefusal(off, "Bash", null), undefined);
});

test("with force pushes off the executor refuses before asking for approval and never runs the command", async () => {
  const run = gitPolicyExecutor({ allowForcePush: false });
  const refused = await run.run("git push --force origin main");
  assert.equal(refused.success, false);
  assert.match(refused.error?.message ?? "", /Force-pushing is turned off for the agent/u);
  assert.equal(run.requests.length, 0, "no approval request is shown");
  assert.deepEqual(run.commands, [], "the command never reaches the execution port");

  // The fake execution port returns a bare result, so only the fact that the command ran is asserted.
  await run.run("git push origin main");
  assert.deepEqual(run.commands, ["git push origin main"]);
});

test("with force pushes allowed, or no Host policy, the rule steps aside for the normal permission flow", async () => {
  for (const policy of [{ allowForcePush: true }, undefined]) {
    const run = gitPolicyExecutor(policy);
    await run.run("git push --force origin main");
    assert.equal(run.requests.length, 1, "the user is still asked");
    assert.deepEqual(run.commands, ["git push --force origin main"]);
  }
});
