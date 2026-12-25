// Guest acceptance for VM isolation (specs/isolated-vm-workspace-v153-row-736.md, "Verification"):
// the production Bash and TerminalStart handlers run real commands in a real Virtualization.framework
// guest through the signed runner. An explicit gate: it is skipped unless ORVLET_ISOLATED_VM_DIR names
// a folder with bin/orvlet-isolated-vm (signed with com.apple.security.virtualization),
// output/Image and output/initramfs.cpio.gz (see packages/desktop/native/isolated-vm-workspace/guest-image).
// Run with: ORVLET_ISOLATED_VM_DIR=... pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/isolated-vm-guest-acceptance.row736.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import { bashToolEntry } from "../../core/src/tool/handlers/bash.ts";
import { terminalStartEntry, terminalWriteEntry } from "../../core/src/tool/handlers/terminal-entries.ts";
import type { ToolExecutionContext } from "../../core/src/tool/types.ts";

const execFileAsync = promisify(execFile);
const resourcesDir = process.env.ORVLET_ISOLATED_VM_DIR;
const skip =
  process.platform !== "darwin" || process.arch !== "arm64"
    ? "needs macOS on Apple silicon"
    : !resourcesDir
      ? "ORVLET_ISOLATED_VM_DIR is not set (explicit gate)"
      : false;

let base: string;
let ws: string;
let vmTmp: string;
let settingsPath: string;
const evidence: Record<string, unknown> = {};

async function useProject(policy: Record<string, unknown>): Promise<void> {
  await writeFile(
    settingsPath,
    JSON.stringify({
      version: 1,
      isolatedVm: {
        runnerPath: join(resourcesDir!, "bin", "orvlet-isolated-vm"),
        kernelPath: join(resourcesDir!, "output", "Image"),
        initialRamdiskPath: join(resourcesDir!, "output", "initramfs.cpio.gz"),
      },
      projects: { [ws]: { mode: "read-only", network: "off", isolation: "vm", ...policy } },
    }),
  );
}

function newAdapter(): NodeExecutionAdapter {
  return new NodeExecutionAdapter({
    outputRootDir: join(base, "exec"),
    commandSandbox: { settingsPath, tmpDir: vmTmp },
  });
}

function context(adapter: NodeExecutionAdapter, signal = new AbortController().signal): ToolExecutionContext {
  return {
    toolCallId: "call-vm-guest",
    traceId: "trace-vm-guest",
    abortSignal: signal,
    executionPort: adapter,
    workingDirectory: ws,
    workspaceRoot: ws,
    sessionId: "session-vm-guest",
  } as unknown as ToolExecutionContext;
}

interface BashOutput {
  stdout?: string;
  stderr?: string;
  exitCode?: number;
  output?: string;
}

async function bash(command: string, signal?: AbortSignal): Promise<BashOutput & { text: string; ms: number }> {
  const adapter = newAdapter();
  const started = Date.now();
  try {
    const output = (await bashToolEntry.handler({ command, timeout: 120_000 }, context(adapter, signal))) as BashOutput;
    return { ...output, text: `${output.stdout ?? ""}${output.output ?? ""}\n${output.stderr ?? ""}`, ms: Date.now() - started };
  } finally {
    await adapter.close();
  }
}

/** Runner processes started for this test's private request folder. */
async function runnerProcesses(): Promise<string[]> {
  const { stdout } = await execFileAsync("/bin/ps", ["-axo", "pid=,command="]).catch(() => ({ stdout: "" }));
  return stdout
    .split("\n")
    // The runner itself; the adapter's parent-death watchdog shell names it only as an argument.
    .filter((line) => /^\s*\d+\s+\S*orvlet-isolated-vm\s/u.test(line) && line.includes(vmTmp));
}

/** The private request folders left after a command; removal runs right after the exit, so wait briefly. */
async function settledRequestFolders(folder: string): Promise<string[]> {
  let names = await readdir(folder);
  for (let attempt = 0; attempt < 50 && names.length > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 20));
    names = await readdir(folder);
  }
  return names;
}

before(async () => {
  if (skip) return;
  // Under the home folder, as a real project is; the home folder itself is never shared.
  base = await realpath(await mkdtemp(join(homedir(), ".cache", "orvlet-vm-acceptance-")));
  ws = join(base, "project");
  vmTmp = join(base, "vm-tmp");
  settingsPath = join(base, "command-sandbox.json");
  await mkdir(ws, { recursive: true });
  await mkdir(vmTmp);
  await writeFile(join(ws, "input.txt"), "hello from the host workspace\n");
});

after(async () => {
  if (skip) return;
  if (process.env.ORVLET_ISOLATED_VM_EVIDENCE) {
    await writeFile(process.env.ORVLET_ISOLATED_VM_EVIDENCE, `${JSON.stringify(evidence, null, 2)}\n`);
  }
  await rm(base, { recursive: true, force: true });
});

test("Read only: the guest mounts the workspace, reads it, and cannot write to it", { skip }, async () => {
  await useProject({ mode: "read-only" });
  const result = await bash("uname -sm; id -u; pwd; cat input.txt; echo attempt > ro-attempt.txt; echo write-exit=$?");
  evidence.readOnly = { ms: result.ms, exitCode: result.exitCode, text: result.text.trim() };
  assert.match(result.text, /Linux aarch64/u);
  assert.match(result.text, /\/workspace\/project/u);
  assert.match(result.text, /hello from the host workspace/u);
  assert.match(result.text, /Read-only file system/u);
  assert.match(result.text, /write-exit=1/u);
  assert.equal(existsSync(join(ws, "ro-attempt.txt")), false);
  assert.deepEqual(await runnerProcesses(), [], "the VM stopped after the command");
  assert.deepEqual(await settledRequestFolders(vmTmp), []);
});

test("Workspace write: a guest write appears in the host workspace", { skip }, async () => {
  await useProject({ mode: "workspace-write" });
  const result = await bash("echo written-in-guest > guest-wrote.txt && cat guest-wrote.txt");
  evidence.workspaceWrite = { ms: result.ms, exitCode: result.exitCode, text: result.text.trim() };
  assert.equal(result.exitCode ?? 0, 0);
  assert.equal(await readFile(join(ws, "guest-wrote.txt"), "utf8"), "written-in-guest\n");
  assert.deepEqual(await runnerProcesses(), []);
});

test("the host home folder and Orvlet's private state are not reachable from the guest", { skip }, async () => {
  await useProject({ mode: "workspace-write" });
  const home = homedir();
  const result = await bash(
    [
      `echo HOME=$HOME`,
      `ls ${home} >/dev/null 2>&1; echo home-ls=$?`,
      `cat ${home}/.zshrc >/dev/null 2>&1; echo zshrc=$?`,
      `ls ${home}/.orvlet >/dev/null 2>&1; echo orvlet-state=$?`,
      `ls /Users >/dev/null 2>&1; echo users=$?`,
      `ls /`,
    ].join("; "),
  );
  evidence.homeDenial = { ms: result.ms, text: result.text.trim() };
  assert.match(result.text, /HOME=\/tmp\/orvlet-home/u);
  assert.match(result.text, /home-ls=[1-9]/u);
  assert.match(result.text, /zshrc=[1-9]/u);
  assert.match(result.text, /orvlet-state=[1-9]/u);
  assert.match(result.text, /users=[1-9]/u);
});

test("network off attaches no guest network device; network on configures the NAT interface", { skip }, async () => {
  await useProject({ mode: "read-only", network: "off" });
  const off = await bash("cat /proc/net/dev");
  await useProject({ mode: "read-only", network: "on" });
  const on = await bash("cat /proc/net/dev; cat /proc/net/route");
  evidence.network = { off: off.text.trim(), on: on.text.trim() };
  assert.doesNotMatch(off.text, /eth0/u);
  assert.match(on.text, /eth0/u);
  assert.match(on.text, /eth0\s+00000000\s+[0-9A-F]{8}/u, "a default route through the NAT gateway");
});

test("TerminalStart runs an interactive shell in the guest", { skip }, async () => {
  await useProject({ mode: "workspace-write" });
  const adapter = newAdapter();
  try {
    const started = (await terminalStartEntry.handler(
      { command: "sh", wait_for: "[$#] ", timeout_ms: 30_000 },
      context(adapter),
    )) as { backgroundTaskId?: string; output?: string };
    const terminalId = started.backgroundTaskId;
    assert.ok(terminalId, `a running terminal (${JSON.stringify(started)})`);
    const answer = (await terminalWriteEntry.handler(
      { terminal_id: terminalId, input: "echo term-$((6*7)) $(uname -s)", wait_for: "term-42 Linux", timeout_ms: 30_000 },
      context(adapter),
    )) as { output?: string };
    assert.match(answer.output ?? "", /term-42 Linux/u);
    const closed = (await terminalWriteEntry.handler(
      { terminal_id: terminalId, input: "exit", timeout_ms: 30_000 },
      context(adapter),
    )) as { status?: string; exitCode?: number };
    evidence.terminal = { start: started.output, answer: answer.output, closed };
  } finally {
    await adapter.close();
  }
  assert.deepEqual(await runnerProcesses(), [], "closing the terminal stopped its VM");
  assert.deepEqual(await settledRequestFolders(vmTmp), []);
});

test("cancelling a running guest command stops the VM", { skip }, async () => {
  await useProject({ mode: "read-only" });
  const controller = new AbortController();
  const running = bash("echo started; sleep 600", controller.signal);
  let seen = false;
  for (let attempt = 0; attempt < 200 && !seen; attempt += 1) {
    seen = (await runnerProcesses()).length > 0;
    if (!seen) await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert.ok(seen, "the runner started");
  await new Promise((resolve) => setTimeout(resolve, 3000));
  const abortedAt = Date.now();
  controller.abort();
  await running.catch(() => undefined);
  let remaining = await runnerProcesses();
  for (let attempt = 0; attempt < 100 && remaining.length > 0; attempt += 1) {
    await new Promise((resolve) => setTimeout(resolve, 100));
    remaining = await runnerProcesses();
  }
  evidence.cancel = { stopMs: Date.now() - abortedAt, remaining };
  assert.deepEqual(remaining, []);
  assert.deepEqual(await settledRequestFolders(vmTmp), []);
});
