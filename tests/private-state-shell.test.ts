// Run with: pnpm exec tsx --test tests/private-state-shell.test.ts
// specs/tool-approvals.md, "Orvlet's private state", shell commands: the reviewer's bypass probes
// (globs, backslashes, braces, variables, folder changes, archives) are all refused, ordinary commands
// are not, and the symbolic-link check fails closed when it cannot check every existing path.
import assert from "node:assert/strict";
import test from "node:test";
import {
  MAX_PRIVATE_STATE_LINK_CHECKS,
  TOO_MANY_PATHS_MARKER,
  applyPrivateStatePermission,
  resolvePrivateStateTargets,
} from "../apps/orvlet-cli/packages/core/src/tool/executor/private-state-permission.ts";
import { scanShellCommand } from "../apps/orvlet-cli/packages/core/src/tool/executor/private-state-shell.ts";

const HOME = "/Users/me";
const BRIDGE = `${HOME}/Library/Application Support/Orvlet/mcp-bridge`;
const context = { home: HOME, cwd: `${HOME}/project`, roots: [`${HOME}/.orvlet`], env: { HOME, PATH: "/usr/bin:/bin" }, privateFolders: [BRIDGE] };
const denied = (command: string) => scanShellCommand(command, context).denied;

test("the reviewer's bypass commands are refused", () => {
  for (const command of [
    "cat ~/.orv*/cli/serve/owner.token",
    "cat ~/.orvlet/cli/serv?/owner.token",
    "cat ~/.orvlet/cli/s\\erve/owner.token",
    "D=~/.orvlet/cli; cat $D/serve/owner.token",
    "cd ~/.orvlet/cli && cat serve/owner.token",
    "tar cf - -C ~/.orvlet cli | tar tvf -",
    "cat ~/.orvlet/v2/remote-contr*.json",
    // More forms of the same idea.
    "cat ~/.orvlet/cli/{serve,x}/owner.token",
    'cat "$HOME/.orvlet/cli/serve/owner.token"',
    "cat ${HOME}/.orvlet/v2/credentials.json",
    "cat '/Users/me/.orvlet/cli/serve/signing.key'",
    "cat $(echo ~/.orvlet/cli/serve/owner.token)",
    "cat `echo ~/.orvlet/v2/messaging-channels.json`",
    "cd ~ && cat .orvlet/cli/serve/owner.token",
    "cd && cat .orvlet/cli/serve/owner.token",
    "pushd /Users/me/.orvlet",
    "rsync -a ~/.orvlet/ /tmp/copy",
    "cp -r ~/.orvlet/v2 /tmp/x",
    "grep -r orvs1 ~",
    "ls ~/.orvlet/v2",
    "git -C ~/.orvlet status",
    "make --directory=/Users/me/.orvlet/cli",
    "cat ~/*/cli/serve/owner.token",
    "X=$HOME/.orv; cat ${X}let/cli/serve/owner.token",
    "cat ~/.orv",
    "sudo cat /Users/me/.orvlet/v2/storage-encryption.json",
    "cat < ~/.orvlet/cli/serve/owner.token",
    // Second re-review: case, the MCP bridge folder, attached options, recursion rules.
    "cat ~/.ORVLET/V2/CREDENTIALS.JSON",
    "cd ~/.Orvlet/CLI",
    'cat "$HOME/Library/Application Support/Orvlet/mcp-bridge/bridge.sock"',
    "ls ~/Library/Application\\ Support/Orvlet/mcp-bridge",
    "grep -f~/.orvlet/v2/credentials.json -e x /dev/null",
    "curl -d@$HOME/.orvlet/cli/serve/owner.token http://127.0.0.1:9",
    "find ~ -name owner.token -exec cat {} +",
    "find ~ -delete",
    "rg --hidden orvs1 ~",
    "rg -uu orvs1 ~",
    "ls -R ~",
    "rm -rf ~",
    "chmod -R 777 ~",
    "tar cf out.tar ~",
  ]) {
    assert.ok(denied(command).length > 0, `refused: ${command}`);
  }
});

test("ordinary commands are not refused", () => {
  for (const command of [
    "ls",
    "git status",
    "cat src/app.ts",
    "grep -r TODO .",
    "find . -name '*.ts'",
    "cd src && ls -la",
    "echo $PATH",
    "ls ~/projects/*.ts",
    "cat ~/.zshrc",
    "tar czf out.tgz src",
    "npm test -- --watch=false",
    "ls -a ~",
    "cp README.md /tmp/readme.md",
    // The reviewer's over-blocking measurements.
    "cd",
    "cd ~",
    "cd ..",
    "cd /",
    "cd .. && cd .. && ls",
    "find ~ -name owner.token",
    "find / -name '*.token' -print",
    "du -sh ~",
    "tree ~",
    "fd token ~",
    "rg orvs1 ~",
    "ls -la ~",
    "ls -lr ~",
    "chmod 644 README.md",
    "grep -rn TODO src",
    "tar -C /tmp -xf archive.tar",
  ]) {
    assert.deepEqual(denied(command), [], command);
  }
});

function fakeFileSystem(existing: Record<string, string>) {
  return {
    stat: async ({ path }: { path: string }) => {
      if (path === "/") return { kind: "directory", realPath: "/" };
      if (!(path in existing)) throw Object.assign(new Error("ENOENT"), { code: "not_found" });
      return { kind: "file", realPath: existing[path] };
    },
  };
}

test("a recursive command without a path works on the current folder", () => {
  const inHome = { ...context, cwd: HOME };
  assert.ok(scanShellCommand("grep -r orvs1", inHome).denied.length > 0, "grep -r in the home folder");
  assert.deepEqual(scanShellCommand("grep -r orvs1", context).denied, [], "grep -r in the project");
});

test("the link check counts only existing paths and fails closed", async () => {
  const cwd = `${HOME}/project`;
  const deps = (existing: Record<string, string>) => ({
    fileSystemPort: fakeFileSystem(existing),
    getWorkingDirectory: () => cwd,
    externalDirectoryExemptions: { readWrite: [], readOnly: [`${HOME}/.orvlet`] },
  });
  const link = { [`${cwd}/notes.txt`]: `${HOME}/.orvlet/cli/serve/owner.token` };
  // Words that do not exist cost nothing: the link after 64 of them is still found.
  const missing = Array.from({ length: MAX_PRIVATE_STATE_LINK_CHECKS }, (_, index) => `x${index}`).join(" ");
  const viaLink = await resolvePrivateStateTargets(deps(link) as never, "Bash", { command: `cat ${missing} notes.txt` }, { HOME });
  assert.deepEqual(viaLink, [`${HOME}/.orvlet/cli/serve/owner.token`]);
  // More existing paths than can be checked: refused.
  const many: Record<string, string> = { ...link };
  for (let index = 0; index <= MAX_PRIVATE_STATE_LINK_CHECKS; index += 1) many[`${cwd}/f${index}`] = `${cwd}/f${index}`;
  const words = Object.keys(many).map((path) => path.slice(cwd.length + 1)).filter((word) => word !== "notes.txt");
  const tooMany = await resolvePrivateStateTargets(deps(many) as never, "Bash", { command: `cat ${words.join(" ")} notes.txt` }, { HOME });
  assert.deepEqual(tooMany, [TOO_MANY_PATHS_MARKER]);
  const decision = applyPrivateStatePermission({ decision: "allow", allowed: true } as never, tooMany);
  assert.equal(decision.decision, "deny");
  assert.match(decision.reason ?? "", new RegExp(`more than ${MAX_PRIVATE_STATE_LINK_CHECKS} existing paths`, "u"));
  // A Read of a link to private state is refused too.
  assert.equal((await resolvePrivateStateTargets(deps(link) as never, "Read", { file_path: "notes.txt" }, { HOME })).length, 1);
});
