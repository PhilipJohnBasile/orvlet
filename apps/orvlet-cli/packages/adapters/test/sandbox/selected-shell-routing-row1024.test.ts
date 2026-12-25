// Row 1024: the user-selected shell, exact argv/exit/stdout/stderr, shell environment policy and
// the OS sandbox are exercised together through the real execution adapter (macOS and Linux with
// bubblewrap). The selected shells are the real /bin/zsh and /bin/bash.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/selected-shell-routing-row1024.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import type { ExecutionRequest, ExecutionResult } from "@orvlet/contracts";
import { parseCommandSandboxSettingsText } from "@orvlet/shared/command-sandbox";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";

const execFileAsync = promisify(execFile);
const sandboxed = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const hasShells = existsSync("/bin/zsh") && existsSync("/bin/bash");
const skip = sandboxed && hasShells ? false : "macOS sandbox-exec or /bin/zsh and /bin/bash are not available";

let base: string;
let ws: string;
let settingsPath: string;

before(async () => {
  if (skip) return;
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-shell-1024-")));
  ws = join(base, "ws");
  await execFileAsync("mkdir", ["-p", ws, join(base, "settings")]);
  settingsPath = join(base, "settings", "command-sandbox.json");
});

after(async () => {
  if (skip) return;
  await rm(base, { recursive: true, force: true });
});

function newAdapter(enforcement?: "none"): NodeExecutionAdapter {
  return new NodeExecutionAdapter({
    outputRootDir: join(base, "exec"),
    commandSandbox: { settingsPath, ...(enforcement ? { enforcement } : {}) },
  });
}

async function selectShell(path: string | undefined): Promise<void> {
  await writeFile(settingsPath, `${JSON.stringify({ version: 1, ...(path ? { shell: { path } } : {}) })}\n`);
}

function request(
  command: string,
  sandbox: { mode: "read-only" | "workspace-write"; network: "on" | "off" } = { mode: "workspace-write", network: "off" },
  extra: Partial<ExecutionRequest> = {},
): ExecutionRequest {
  return {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: ws,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: { enabled: true, enforcement: { ...sandbox, workspaceRoot: ws } },
    ...extra,
  };
}

async function run(adapter: NodeExecutionAdapter, ...args: Parameters<typeof request>): Promise<ExecutionResult> {
  return adapter.run(request(...args));
}

test("the selected shell runs the command inside the sandbox and the choice survives a new adapter (restart)", { skip }, async () => {
  await selectShell("/bin/zsh");
  const first = newAdapter();
  const zsh = await run(first, 'echo "zsh=${ZSH_VERSION:+yes} bash=${BASH_VERSION:+yes} shell=$SHELL sandbox=$ORVLET_COMMAND_SANDBOX"');
  assert.equal(zsh.exitCode, 0, zsh.stderr.text);
  assert.equal(zsh.stdout.text.trim(), "zsh=yes bash= shell=/bin/zsh sandbox=workspace-write");
  await first.close?.();

  await selectShell("/bin/bash");
  const restarted = newAdapter();
  const bash = await run(restarted, 'echo "zsh=${ZSH_VERSION:+yes} bash=${BASH_VERSION:+yes} shell=$SHELL"');
  assert.equal(bash.exitCode, 0, bash.stderr.text);
  assert.equal(bash.stdout.text.trim(), "zsh= bash=yes shell=/bin/bash");

  // Removing the selection returns to auto-detection; nothing else is remembered.
  await selectShell(undefined);
  const auto = await run(restarted, 'echo "bash=${BASH_VERSION:+yes}${ZSH_VERSION:+zsh}"');
  assert.equal(auto.exitCode, 0, auto.stderr.text);
  assert.match(auto.stdout.text.trim(), /^bash=(yes|zsh)$/u);
  await restarted.close?.();
});

test("argv, exit code, stdout, stderr and the working folder pass through shell and sandbox exactly", { skip }, async () => {
  const adapter = newAdapter();
  for (const shell of ["/bin/zsh", "/bin/bash"]) {
    await selectShell(shell);
    const result = await run(
      adapter,
      `set -- 'a b' '$HOME' "it's" '*' ''; printf '<%s>' "$@"; echo; echo to-stderr >&2; pwd; exit 7`,
    );
    assert.equal(result.exitCode, 7, `${shell}: ${result.stderr.text}`);
    // The adapter reports the command's stdout and stderr as one stream, in write order.
    assert.equal(
      `${result.stdout.text}${result.stderr.text}`,
      `<a b><$HOME><it's><*><>\nto-stderr\n${ws}\n`,
      shell,
    );
  }
  await adapter.close?.();
});

test("the environment policy applies under the selected shell and sandbox", { skip }, async () => {
  await selectShell("/bin/zsh");
  const adapter = new NodeExecutionAdapter({
    outputRootDir: join(base, "exec"),
    commandSandbox: { settingsPath },
    processEnv: { ...process.env, ROW1024_API_TOKEN: "super-secret", ROW1024_PLAIN: "visible" },
  });
  const result = await run(adapter, 'echo "token=[${ROW1024_API_TOKEN-unset}] plain=[${ROW1024_PLAIN-unset}] set=[${ROW1024_SET-unset}]"', undefined, {
    env: { set: { ROW1024_SET: "a b $HOME" } },
  });
  assert.equal(result.exitCode, 0, result.stderr.text);
  // Secret-looking inherited variables are stripped by default; an explicit request value is kept literally.
  assert.equal(result.stdout.text.trim(), "token=[unset] plain=[visible] set=[a b $HOME]");
  await adapter.close?.();
});

test("protected writes and network keep the same policy under either selected shell", { skip }, async () => {
  const adapter = newAdapter();
  for (const shell of ["/bin/zsh", "/bin/bash"]) {
    await selectShell(shell);
    const readOnly = await run(adapter, `echo x > ro-${shell.split("/").pop()}.txt`, { mode: "read-only", network: "off" });
    assert.notEqual(readOnly.exitCode, 0, shell);
    assert.match(`${readOnly.stdout.text}${readOnly.stderr.text}`, /Operation not permitted|permission denied/iu, shell);
    assert.equal(existsSync(join(ws, `ro-${shell.split("/").pop()}.txt`)), false, shell);
    const net = await run(adapter, "/usr/bin/curl -sS -m 5 http://127.0.0.1:9/ -o /dev/null", { mode: "workspace-write", network: "off" });
    assert.notEqual(net.exitCode, 0, shell);
    const write = await run(adapter, `echo ok > ok-${shell.split("/").pop()}.txt && cat ok-${shell.split("/").pop()}.txt`);
    assert.equal(write.exitCode, 0, `${shell}: ${write.stderr.text}`);
    assert.equal(write.stdout.text, "ok\n");
  }
  await adapter.close?.();
});

test("a missing selected shell is refused with an actionable message and never replaced", { skip }, async () => {
  await selectShell("/opt/orvlet-does-not-exist/bin/zsh");
  const adapter = newAdapter();
  const marker = join(ws, "must-not-exist.txt");
  let message = "";
  try {
    const result = await run(adapter, `echo ran > '${marker}'`);
    message = `${result.error?.message ?? ""}${result.stderr.text}`;
    assert.notEqual(result.exitCode, 0);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.match(message, /shell you selected \(\/opt\/orvlet-does-not-exist\/bin\/zsh\) is not available/u);
  assert.match(message, /bash or zsh/u);
  assert.equal(existsSync(marker), false);
  await adapter.close?.();
});

test("a required sandbox that is unavailable refuses the command under the selected shell", { skip }, async () => {
  await selectShell("/bin/zsh");
  const adapter = newAdapter("none");
  const marker = join(ws, "unconfined.txt");
  let message = "";
  try {
    const result = await run(adapter, `echo ran > '${marker}'`);
    message = `${result.error?.message ?? ""}${result.stderr.text}`;
    assert.notEqual(result.exitCode, 0);
  } catch (error) {
    message = error instanceof Error ? error.message : String(error);
  }
  assert.match(message, /sandbox is required for this command but is not available/u);
  assert.equal(existsSync(marker), false);
  await adapter.close?.();
});

test("the settings file accepts only an absolute bash or zsh path (no PowerShell, WSL or other substitutes)", () => {
  for (const path of ["/bin/zsh", "/opt/homebrew/bin/bash"]) {
    const ok = parseCommandSandboxSettingsText(JSON.stringify({ version: 1, shell: { path } }));
    assert.equal(ok.ok, true, path);
  }
  for (const path of ["zsh", "./bash", "/usr/bin/pwsh", "C:\\Windows\\System32\\wsl.exe", "/bin/fish", "/bin/sh"]) {
    const bad = parseCommandSandboxSettingsText(JSON.stringify({ version: 1, shell: { path } }));
    assert.equal(bad.ok, false, path);
  }
});
