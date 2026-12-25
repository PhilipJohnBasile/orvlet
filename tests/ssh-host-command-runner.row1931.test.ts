// The real Host command runner with harmless fixture commands (specs/ssh-remote-workspaces.md, row 1931).
// No SSH, no ~/.ssh and no network: the commands only print text.
// Run with: pnpm exec tsx --test tests/ssh-host-command-runner.row1931.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { resolveSshHostCommand } from "../packages/desktop/src/main/sshHostCommandRunner.ts";

test("output names the host; user and port come from it, the form user is the fallback", async () => {
  assert.deepEqual(await resolveSshHostCommand({ command: "echo me@build-7.example.com:2222" }), { ok: true, host: "build-7.example.com", port: 2222, username: "me" });
  assert.deepEqual(await resolveSshHostCommand({ command: "echo pool-3.example.com", username: "form" }), { ok: true, host: "pool-3.example.com", username: "form" });
});

test("a script can choose the machine each time it runs", async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-hostcmd-"));
  try {
    const command = `n=$(cat '${dir}/n' 2>/dev/null || echo 0); n=$((n+1)); echo $n > '${dir}/n'; echo u@node-$n.example`;
    const first = await resolveSshHostCommand({ command });
    const second = await resolveSshHostCommand({ command });
    assert.equal(first.ok && first.host, "node-1.example");
    assert.equal(second.ok && second.host, "node-2.example");
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("failure, empty output and invalid output connect nowhere", async () => {
  const failed = await resolveSshHostCommand({ command: "echo boom >&2; exit 3" });
  assert.equal(failed.ok, false);
  assert.match(failed.ok ? "" : failed.error, /failed \(exit 3\): boom/u);
  const empty = await resolveSshHostCommand({ command: "true" });
  assert.equal(empty.ok, false);
  const invalid = await resolveSshHostCommand({ command: "echo 'u@-oProxyCommand=x'" });
  assert.equal(invalid.ok, false);
  assert.equal((await resolveSshHostCommand({ command: "   " })).ok, false);
  assert.equal((await resolveSshHostCommand({ command: 5 })).ok, false);
});

test("output is capped, a hung command is stopped, standard input is closed", async () => {
  const huge = await resolveSshHostCommand({ command: "yes aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa | head -c 1000000" });
  assert.equal(huge.ok, false);
  assert.match(huge.ok ? "" : huge.error, /too much output/u);
  const started = Date.now();
  const slow = await resolveSshHostCommand({ command: "sleep 30" }, { timeoutMs: 300 });
  assert.equal(slow.ok, false);
  assert.match(slow.ok ? "" : slow.error, /did not finish/u);
  assert.ok(Date.now() - started < 5_000);
  const stdin = await resolveSshHostCommand({ command: "cat >/dev/null; echo u@eof.example" });
  assert.equal(stdin.ok && stdin.host, "eof.example");
});

test("the command runs in the given folder with the given environment only", async () => {
  const result = await resolveSshHostCommand({ command: 'echo "u@$PICK.example"' }, { env: { PATH: process.env.PATH, PICK: "from-env" }, cwd: tmpdir() });
  assert.equal(result.ok && result.host, "from-env.example");
});
