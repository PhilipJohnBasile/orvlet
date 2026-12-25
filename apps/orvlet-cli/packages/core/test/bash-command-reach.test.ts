// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/bash-command-reach.test.ts
// specs/tool-approvals.md, "What deny and ask rules see": the shared helper, and the Bash and
// RemoteExec deny/ask rules that use it (fail closed when a line cannot be followed; allow unchanged).
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionRuleBehavior } from "@orvlet/contracts";
import { normalizeCommandName, reachableCommands } from "../src/tool/handlers/bash-command-reach.ts";
import { resolveBashPermissionRulePolicy } from "../src/tool/handlers/bash-command-permission-policy.ts";
import { remoteExecRuleMatches } from "../src/tool/handlers/remote-exec-rules.ts";

function reach(line: string): { commands: string[]; failClosed: boolean } {
  const result = reachableCommands(line);
  return { commands: result.commands.map((argv) => argv.join(" ")), failClosed: result.failClosed };
}

function bashMatches(command: string, behavior: PermissionRuleBehavior, ruleContent: string): boolean {
  const policy = resolveBashPermissionRulePolicy({ command });
  assert.ok(policy);
  return policy.evaluateRules(behavior, [{ toolName: "Bash", ruleContent }]);
}

const on = (command: string) => ({ environment: "build-box", command });

/** Every line here runs `rm`, so an `rm` deny or ask rule must match it (the reviewer's repros). */
const RUNS_RM = [
  "rm -rf x",
  "\\rm -rf x",
  "r\\m -rf x",
  "r''m -rf x",
  '"rm" -rf x',
  "/bin/rm -rf x",
  "./rm x",
  "rm -rf x > /dev/null",
  "rm -rf x 2>&1",
  "( rm -rf x )",
  "{ rm -rf x; }",
  "echo hi &\nrm -rf x",
  "rm -rf x &",
  "if true; then rm -rf x; fi",
  "for i in 1; do rm -rf x; done",
  "while false; do :; done; until true; do rm x; done",
  "case a in a) rm -rf x;; esac",
  "stdbuf -o0 rm -rf x",
  "ionice -c3 rm -rf x",
  "doas rm -rf x",
  "doas -u root rm -rf x",
  "chroot / rm -rf x",
  "setsid rm -rf x",
  "script -qc 'rm -rf x' /dev/null",
  "script -q /dev/null rm -rf x",
  "parallel rm ::: x",
  "watch rm -rf x",
  "watch -n 1 'rm -rf x'",
  "busybox rm -rf x",
  "builtin command rm -rf x",
  "command -p rm -rf x",
  "nice -n 5 rm -rf x",
  "nice -5 rm -rf x",
  "timeout -v 5 rm -rf x",
  "timeout --preserve-status 5 rm -rf x",
  "env -i rm -rf x",
  "env - rm -rf x",
  "env -u HOME FOO=1 rm x",
  "sudo -u root rm -rf x",
  "sudo -iu root rm -rf x",
  "sudo -uroot rm -rf x",
  "sudo -g wheel -C 3 -D /tmp -h host -p pw -r role -t type -T 5 rm -rf x",
  "xargs -0 rm < list",
  "echo x | xargs rm",
  "ls | xargs rm -f",
  "find . -exec rm {} \\;",
  "find . -name '*.o' -execdir rm -f {} +",
  "sh -c 'rm -rf x'",
  "bash -lc 'rm -rf x'",
  "bash -c -- 'rm -rf x'",
  "bash -o posix -O extglob --norc -c 'rm -rf x'",
  "sh -e -c 'rm -rf x'",
  "zsh -c 'rm x'",
  "fish -c 'rm x'",
  "ksh93 -c 'rm x'",
  "mksh -c 'rm x'",
  "ash -c 'rm x'",
  "csh -c 'rm x'",
  "tcsh -c 'rm x'",
  "eval rm -rf x",
  "eval 'rm -rf x'",
  "exec rm -rf x",
  "time rm -rf x",
  "nohup rm -rf x",
  "caffeinate rm -rf x",
  "caffeinate -i -t 5 rm -rf x",
  "arch -arm64 rm -rf x",
  "flock /tmp/l rm -rf x",
  "flock /tmp/l -c 'rm -rf x'",
  "unshare rm -rf x",
  "taskset 1 rm -rf x",
  "su -c 'rm -rf x'",
  "su root -c 'rm -rf x'",
  "xargs -I{} rm {} < l",
  "env -S 'rm -rf x'",
  "env --split-string='rm -rf x'",
  "sudo sh -c 'rm -rf x'",
  "echo `rm -rf x`",
  "echo $(rm -rf x)",
  'echo "$(rm -rf x)"',
  "x=$(rm -rf x) true",
  "cat <(rm -rf x)",
  "cat > >(rm -rf x)",
  "cat <<EOF\nhi\nEOF\nrm -rf x",
  "true | rm -rf x",
  "coproc rm -rf x",
  "! rm -rf x",
  "[[ -n x ]] && rm -rf x",
  "x=1 rm -rf x",
  "sh -c \"sh -c 'rm deep'\"",
];

/** Lines that cannot be followed: every deny or ask rule with content matches them. */
const FAILS_CLOSED = [
  "rm$IFS-rf x",
  "$CMD -rf x",
  "$(echo rm) -rf x",
  'xargs "$TOOL" x',
  'sh -c "$CMD"',
  "eval $CMD",
  "echo 'rm -rf x' | sh",
  "bash <<< 'rm -rf x'",
  "bash < script.sh",
  "sh build.sh",
  "bash -s",
  "source ./env.sh",
  ". ./env.sh",
  "alias k=rm\nk -rf x",
  "shopt -s expand_aliases\nalias k=rm\nk -rf x",
  "trap 'rm -rf x' EXIT",
  "g() { :; }; g",
  "f() { rm -rf x; }; f",
  "timeout 5",
  "sudo",
  "find . -exec",
  "su",
  "sh -c 'if then'",
  "echo 'unterminated",
  `${"eval ".repeat(10)}rm deep`,
];

test("the helper normalizes command names", () => {
  assert.equal(normalizeCommandName("\\rm"), "rm");
  assert.equal(normalizeCommandName("r\\m"), "rm");
  assert.equal(normalizeCommandName("/bin/rm"), "rm");
  assert.equal(normalizeCommandName("./rm"), "rm");
  assert.equal(normalizeCommandName("rm"), "rm");
});

test("the helper finds every command a line can run", () => {
  for (const line of RUNS_RM) {
    const found = reach(line);
    assert.equal(found.failClosed, false, `${line}: ${reachableCommands(line).reasons.join(", ")}`);
    assert.ok(found.commands.some((command) => command === "rm" || command.startsWith("rm ")), `${JSON.stringify(line)} → ${JSON.stringify(found.commands)}`);
  }
  assert.deepEqual(reach("ls | xargs rm -f").commands, ["ls", "xargs rm -f", "rm -f"]);
  assert.deepEqual(reach("env FOO=1 rm x").commands, ["env FOO=1 rm x", "rm x"]);
  assert.deepEqual(reach("timeout -s KILL -k 2 5s rm x").commands.slice(1), ["rm x"]);
  assert.equal(reach("nice -n 10 nohup sudo -u root time -p command exec rm q").commands.at(-1), "rm q");
  assert.equal(reach(`${"eval ".repeat(4)}rm deep`).commands.at(-1), "rm deep");
});

test("lines that cannot be followed fail closed", () => {
  for (const line of FAILS_CLOSED) assert.equal(reach(line).failClosed, true, JSON.stringify(line));
});

test("ordinary lines neither fail closed nor reach rm", () => {
  for (const line of [
    "ls -la",
    "rmdir x",
    "find . -delete",
    "echo rm -rf x",
    "command -v rm",
    "bash --version",
    "env",
    "xargs",
    "git status && npm test",
    "f() { echo; }",
    "ionice -p 42",
    "taskset -p 42",
  ]) {
    const found = reach(line);
    assert.equal(found.failClosed, false, line);
    assert.equal(found.commands.some((command) => command === "rm" || command.startsWith("rm ")), false, line);
    assert.equal(bashMatches(line, "deny", "rm:*"), false, `deny ${line}`);
  }
});

test("interpreters and remote commands are not looked into (documented)", () => {
  for (const line of [
    "perl -e 'system(\"rm -rf x\")'",
    "python3 -c 'import os; os.system(\"rm -rf x\")'",
    "awk 'BEGIN{system(\"rm -rf x\")}'",
    "ssh localhost rm -rf x",
    "git -c alias.k='!rm -rf x' k",
  ]) {
    assert.equal(bashMatches(line, "deny", "rm:*"), false, line);
  }
});

test("Bash deny and ask rules match every command the line can run, and fail closed", () => {
  for (const command of [...RUNS_RM, ...FAILS_CLOSED]) {
    assert.equal(bashMatches(command, "deny", "rm:*"), true, `deny ${JSON.stringify(command)}`);
    assert.equal(bashMatches(command, "ask", "rm:*"), true, `ask ${JSON.stringify(command)}`);
  }
  assert.equal(bashMatches("ls | xargs echo", "deny", "rm:*"), false);
  assert.equal(bashMatches('sh -c "$SCRIPT"', "ask", "curl:*"), true, "fail closed for any rule");
});

test("Bash allow rules stay single-command only", () => {
  assert.equal(bashMatches("timeout 5 rm x", "allow", "rm:*"), false);
  assert.equal(bashMatches("sh -c 'npm test'", "allow", "npm test:*"), false);
  assert.equal(bashMatches("npm test", "allow", "npm test:*"), true);
  for (const line of ["npm test; rm -rf x", "npm test $(rm -rf x)", "(npm test)", "npm test > out", "X=1 npm test"]) {
    assert.equal(bashMatches(line, "allow", "npm test:*"), false, line);
  }
});

test("RemoteExec deny and ask rules use the same helper", () => {
  for (const command of [...RUNS_RM, ...FAILS_CLOSED]) {
    assert.equal(remoteExecRuleMatches("build-box:rm*", on(command), "deny"), true, `deny ${JSON.stringify(command)}`);
    assert.equal(remoteExecRuleMatches("build-box:rm*", on(command), "ask"), true, `ask ${JSON.stringify(command)}`);
  }
  for (const command of ["rm x", "timeout 5 rm x", "( rm x )"]) {
    assert.equal(remoteExecRuleMatches("build-box:rm*", on(command), "allow"), command === "rm x", `allow ${command}`);
  }
  assert.equal(remoteExecRuleMatches("build-box:rm*", on("ls | xargs echo"), "deny"), false);
  assert.equal(remoteExecRuleMatches("build-box:rm*", on("rmdir x"), "deny"), false);
  assert.equal(remoteExecRuleMatches("gpu:rm*", on('xargs "$TOOL"'), "deny"), false, "another environment's rule");
});
