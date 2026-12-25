// Ledger row 1024: the user-selected shell, shell environment policy, native sandbox and approval
// policy behave the same on a remote host as on this machine.
//
// The "remote host" is this Mac reached over a real SSH session to an unprivileged loopback sshd
// (tests/support/unprivilegedSshd.ts): the probe runs in the sshd session with the remote account's
// own HOME and its own ~/.orvlet/cli/command-sandbox.json, exactly as a deployed remote Local Host
// reads it. It proves SSH transport + remote-side settings + sandbox + approval; it does not deploy
// the packaged remote server (tests/remote-shell-restart-reconnect.row816.test.ts covers that) and
// it is not a Linux/bubblewrap run.
// Run (opt-in; /usr/sbin/sshd, sandbox-exec, /bin/zsh, /bin/bash):
//   ORVLET_TEST_SSHD=1 pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/shell-routing-remote-loopback.row1024.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir, userInfo } from "node:os";
import { join, resolve } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { startTestSshd, sshdAvailable, type TestSshd } from "./support/unprivilegedSshd.ts";

const execFileAsync = promisify(execFile);
const enabled =
  process.env.ORVLET_TEST_SSHD === "1" &&
  sshdAvailable &&
  process.platform === "darwin" &&
  existsSync("/usr/bin/sandbox-exec") &&
  existsSync("/bin/zsh") &&
  existsSync("/bin/bash");
const skip = enabled ? false : "set ORVLET_TEST_SSHD=1 on macOS with sshd, sandbox-exec, zsh and bash";

const repo = resolve(import.meta.dirname, "..");
const tsx = join(repo, "node_modules/.bin/tsx");
const probe = join(repo, "tests/support/shellRoutingHostProbe.row1024.ts");
const IDENTITY = "ssh://row1024@127.0.0.1/work/project";

let base: string;
let localHome: string;
let localWs: string;
let remoteWs: string;
let sshd: TestSshd;

before(async () => {
  if (skip) return;
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-row1024-")));
  localHome = join(base, "local-home");
  localWs = join(base, "local-ws");
  await mkdir(localHome, { recursive: true });
  await mkdir(localWs, { recursive: true });
  sshd = await startTestSshd();
  remoteWs = join(sshd.dir, "remote-ws");
  await mkdir(remoteWs, { recursive: true });
});

after(async () => {
  if (skip) return;
  await sshd?.stop();
  await rm(base, { recursive: true, force: true });
});

async function writeSettings(home: string, shell: string | undefined, identity = IDENTITY): Promise<void> {
  await mkdir(join(home, ".orvlet/cli"), { recursive: true });
  await writeFile(
    join(home, ".orvlet/cli/command-sandbox.json"),
    `${JSON.stringify({
      version: 1,
      projects: { [identity]: { mode: "workspace-write", network: "off", autoApprove: true } },
      ...(shell ? { shell: { path: shell } } : {}),
    })}\n`,
  );
}

function parse(stdout: string): Record<string, any> {
  const line = stdout.split("\n").find((entry) => entry.startsWith("ROW1024_PROBE_JSON "));
  assert.ok(line, `probe printed no result:\n${stdout}`);
  return JSON.parse(line.slice("ROW1024_PROBE_JSON ".length));
}

async function probeLocal(identity = IDENTITY): Promise<Record<string, any>> {
  const { stdout } = await execFileAsync(tsx, ["--tsconfig", "packages/ui/tsconfig.json", probe, localWs, identity], {
    cwd: repo,
    env: { ...process.env, HOME: localHome },
    timeout: 240_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  return parse(stdout);
}

async function probeRemote(identity = IDENTITY): Promise<Record<string, any>> {
  const remoteCommand = [process.execPath ? `cd '${repo}'` : "", `'${tsx}' --tsconfig packages/ui/tsconfig.json '${probe}' '${remoteWs}' '${identity}'`]
    .filter(Boolean)
    .join(" && ");
  const env = { ...process.env, PATH: `${join(process.execPath, "..")}:${process.env.PATH ?? ""}` };
  delete env.SSH_AUTH_SOCK;
  const { stdout } = await execFileAsync(
    "ssh",
    [
      "-i", sshd.clientKey, "-p", String(sshd.port),
      "-o", "IdentitiesOnly=yes", "-o", "BatchMode=yes", "-o", "StrictHostKeyChecking=no",
      "-o", "UserKnownHostsFile=/dev/null", "-o", "LogLevel=ERROR",
      "127.0.0.1", `export PATH='${join(process.execPath, "..")}':/usr/bin:/bin; ${remoteCommand}`,
    ],
    { env, timeout: 300_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return parse(stdout);
}

for (const shell of ["/bin/zsh", "/bin/bash"] as const) {
  const name = shell.split("/").pop()!;
  test(`${name} selected: the remote host (real SSH session) matches this machine`, { skip, timeout: 600_000 }, async () => {
    await writeSettings(localHome, shell);
    await writeSettings(sshd.home, shell);
    const local = await probeLocal();
    const remote = await probeRemote();

    // The probe ran on the remote account's own settings file, in the selected shell, sandboxed.
    assert.equal(remote.source, "project");
    assert.equal(remote.enforced, true);
    assert.equal(remote.enforcement, "seatbelt");
    assert.match(remote.execution.shellIdentity.output, new RegExp(`shell=${shell} sandbox=workspace-write`, "u"));
    assert.equal(remote.execution.argvExitStderr.exitCode, 7);
    assert.equal(remote.execution.argvExitStderr.output, `<a b><$HOME><it's><*><>\nto-stderr\n<ws>\n`);
    assert.equal(remote.execution.envPolicy.output.trim(), "token=[unset] plain=[visible] set=[a b $HOME]");
    assert.notEqual(remote.execution.protectedWrite.exitCode, 0);
    assert.match(remote.execution.protectedWrite.output, /Operation not permitted|permission denied/iu);
    assert.equal(existsSync(join(userInfo().homedir, "orvlet-row1024-denied.txt")), false);
    assert.equal(remote.execution.workspaceWrite.exitCode, 0);
    assert.notEqual(remote.execution.networkOff.exitCode, 0);

    // Same approval policy: sandbox auto-approval allows a sandboxed writing command; sudo still asks.
    assert.equal(remote.approval["npm install left-pad"].ruleId, "sandbox.autoApprove");

    // Everything observable is identical on both hosts (the workspace path is normalized to <ws>).
    assert.deepEqual(remote, local);
  });
}

test("restart keeps only the selected shell; a path alone never matches a remote identity", { skip, timeout: 600_000 }, async () => {
  await writeSettings(sshd.home, "/bin/zsh");
  await sshd.stop().catch(() => undefined);
  sshd = await startTestSshd();
  remoteWs = join(sshd.dir, "remote-ws");
  await mkdir(remoteWs, { recursive: true });
  // The fresh remote host knows nothing: no selection, no project policy. Write only the selection.
  await mkdir(join(sshd.home, ".orvlet/cli"), { recursive: true });
  await writeFile(join(sshd.home, ".orvlet/cli/command-sandbox.json"), `${JSON.stringify({ version: 1, shell: { path: "/bin/zsh" } })}\n`);
  const afterRestart = await probeRemote();
  assert.match(afterRestart.execution.shellIdentity.output, /shell=\/bin\/zsh/u);
  assert.equal(afterRestart.source, "builtin", "no project policy survives a restart that kept only the shell");

  // A policy stored under the bare path is not the remote identity's policy.
  await writeSettings(sshd.home, "/bin/zsh", remoteWs);
  const pathOnly = await probeRemote();
  assert.equal(pathOnly.source, "builtin");
  assert.notEqual(pathOnly.policy.mode, "workspace-write");
  assert.equal(pathOnly.approval["npm install left-pad"].decision, "ask");
});
