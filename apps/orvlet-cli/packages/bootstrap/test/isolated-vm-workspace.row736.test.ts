// Source verification for VM isolation (specs/isolated-vm-workspace-v153-row-736.md): the production
// Bash and TerminalStart handlers run through the real NodeExecutionAdapter, whose VM route spawns a
// controllable stand-in for the signed runner. Checks the mounting decisions, the exact workspace
// identity, framing limits, refusals, cancellation, cleanup and that nothing falls back to the Mac.
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/isolated-vm-workspace.row736.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, readdir, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import test, { after, before } from "node:test";
import type { CommandSandboxSettings } from "@orvlet/shared/command-sandbox";
import { NodeExecutionAdapter } from "../../adapters/src/exec/node-execution-adapter.ts";
import type { IsolatedVmRequestFile } from "../../adapters/src/exec/isolated-vm-spawn.ts";
import { bashToolEntry } from "../../core/src/tool/handlers/bash.ts";
import { terminalStartEntry, terminalWriteEntry } from "../../core/src/tool/handlers/terminal-entries.ts";
import type { ToolExecutionContext } from "../../core/src/tool/types.ts";

const skip = process.platform === "win32" ? "POSIX only" : false;

let base: string;
let ws: string;
let records: string;
let runner: string;
let settingsPath: string;
let vmTmp: string;
let kernel: string;
let initramfs: string;

interface Recorded {
  request: IsolatedVmRequestFile;
  mode: number;
  env: Record<string, string>;
}

/** A stand-in for the signed runner: records the request it was given and emulates the guest. */
function fakeRunnerSource(recordDir: string): string {
  return `#!${process.execPath}
const fs = require("node:fs");
const path = process.argv[2];
const request = JSON.parse(fs.readFileSync(path, "utf8"));
const mode = fs.statSync(path).mode & 0o777;
fs.writeFileSync(${JSON.stringify(recordDir)} + "/" + request.requestId + ".json", JSON.stringify({ request, mode, env: process.env }));
fs.writeFileSync(${JSON.stringify(recordDir)} + "/" + request.requestId + ".pid", String(process.pid));
const command = request.command.arguments[request.command.arguments.length - 1];
process.stdout.write("guest ran: " + command + "\\n");
if (request.terminal) {
  process.stdin.on("data", (data) => {
    process.stdout.write("guest got: " + data);
    if (String(data).includes("quit")) process.exit(0);
  });
} else if (command.includes("sleep")) {
  process.on("SIGTERM", () => process.exit(143));
  setInterval(() => {}, 1000);
} else {
  process.exit(command.includes("exit 3") ? 3 : 0);
}
`;
}

async function writeSettings(settings: Omit<CommandSandboxSettings, "version">): Promise<void> {
  await writeFile(settingsPath, JSON.stringify({ version: 1, ...settings }));
}

function vmProject(policy: Record<string, unknown>, key = ws) {
  return {
    isolatedVm: { runnerPath: runner, kernelPath: kernel, initialRamdiskPath: initramfs },
    projects: { [key]: { mode: "read-only", network: "off", isolation: "vm", ...policy } },
  } as Omit<CommandSandboxSettings, "version">;
}

function newAdapter(entitled = true): NodeExecutionAdapter {
  const adapter = new NodeExecutionAdapter({
    outputRootDir: join(base, "exec"),
    processEnv: { ...process.env, ORVLET_TEST_SECRET: "must-not-reach-the-guest" },
    commandSandbox: { settingsPath, enforcement: "seatbelt", tmpDir: vmTmp },
  });
  adapter.isolatedVmTestSeams = { hasVirtualizationEntitlement: async () => entitled };
  return adapter;
}

function context(adapter: NodeExecutionAdapter, overrides: Partial<ToolExecutionContext> = {}): ToolExecutionContext {
  return {
    toolCallId: "call-vm",
    traceId: "trace-vm",
    abortSignal: new AbortController().signal,
    executionPort: adapter,
    workingDirectory: ws,
    workspaceRoot: ws,
    sessionId: "session-vm",
    ...overrides,
  } as unknown as ToolExecutionContext;
}

async function recorded(): Promise<Recorded[]> {
  const names = (await readdir(records)).filter((name) => name.endsWith(".json"));
  return Promise.all(names.map(async (name) => JSON.parse(await readFile(join(records, name), "utf8")) as Recorded));
}

async function clearRecords(): Promise<void> {
  await rm(records, { recursive: true, force: true });
  await mkdir(records);
}

function outputText(output: unknown): string {
  const value = output as { stdout?: string; stderr?: string; output?: string };
  return `${value.stdout ?? ""}${value.output ?? ""}\n${value.stderr ?? ""}`;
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
  base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-vm-row736-")));
  ws = join(base, "project space");
  records = join(base, "records");
  vmTmp = join(base, "vm-tmp");
  await mkdir(join(ws, "sub"), { recursive: true });
  await mkdir(join(ws, ".git", "hooks"), { recursive: true });
  await mkdir(records);
  await mkdir(vmTmp);
  runner = join(base, "orvlet-isolated-vm");
  await writeFile(runner, fakeRunnerSource(records));
  await chmod(runner, 0o755);
  kernel = join(base, "Image");
  initramfs = join(base, "initramfs.cpio.gz");
  await writeFile(kernel, "kernel");
  await writeFile(initramfs, "initramfs");
  settingsPath = join(base, "command-sandbox.json");
});

after(async () => {
  if (skip) return;
  await rm(base, { recursive: true, force: true });
});

test("Bash in Read only runs through the VM runner with read-only shares and a mapped guest folder", { skip }, async () => {
  await clearRecords();
  await writeSettings(vmProject({}));
  const adapter = newAdapter();
  try {
    const output = await bashToolEntry.handler({ command: "cat notes.txt" }, context(adapter, { workingDirectory: join(ws, "sub") }));
    assert.match(outputText(output), /guest ran: cat notes\.txt/u);
    const [record] = await recorded();
    assert.ok(record, "the runner was spawned");
    const { request } = record;
    const guestRoot = `/workspace/${basename(ws).replace(/[^A-Za-z0-9._-]/gu, "_")}`;
    assert.deepEqual(request.workspaceShares, [{ tag: "orvlet0", hostPath: ws, guestPath: guestRoot, readOnly: true }]);
    assert.equal(request.command.file, "/bin/sh");
    assert.deepEqual(request.command.arguments, ["-c", "cat notes.txt"]);
    assert.equal(request.command.workingDirectory, `${guestRoot}/sub`);
    assert.equal(request.network, "off");
    assert.equal(request.terminal, false);
    assert.match(request.nonce, /^[0-9a-f]{32}$/u);
    assert.equal(record.mode, 0o600, "the request file is private");
    // No host secret or startup state reaches the guest or the runner.
    assert.equal(JSON.stringify(request).includes("must-not-reach-the-guest"), false);
    assert.equal(record.env.ORVLET_TEST_SECRET, undefined);
    assert.equal(record.env.HOME, undefined);
    // The private request folder is removed after the command.
    assert.deepEqual(await settledRequestFolders(vmTmp), []);
  } finally {
    await adapter.close();
  }
});

test("Workspace write shares the root writable and keeps its .git folder read-only; network on attaches NAT", { skip }, async () => {
  await clearRecords();
  await writeSettings(vmProject({ mode: "workspace-write", network: "on" }));
  const adapter = newAdapter();
  try {
    await bashToolEntry.handler({ command: "touch made-in-guest" }, context(adapter));
    const [record] = await recorded();
    const shares = record!.request.workspaceShares;
    assert.equal(shares.length, 2);
    assert.equal(shares[0]!.readOnly, false);
    assert.equal(shares[1]!.hostPath, join(ws, ".git"));
    assert.equal(shares[1]!.guestPath, `${shares[0]!.guestPath}/.git`);
    assert.equal(shares[1]!.readOnly, true);
    assert.equal(record!.request.network, "on");
    // The fake guest does not write; the command never ran on the Mac either.
    assert.equal(existsSync(join(ws, "made-in-guest")), false);
  } finally {
    await adapter.close();
  }
});

test("the exit status of the guest command is the Bash result", { skip }, async () => {
  await clearRecords();
  await writeSettings(vmProject({}));
  const adapter = newAdapter();
  try {
    const output = (await bashToolEntry.handler({ command: "exit 3" }, context(adapter))) as { exitCode?: number };
    assert.equal(output.exitCode, 3);
  } finally {
    await adapter.close();
  }
});

test("refusals never fall back to the Mac: allowlist, missing resources, missing entitlement, oversized command", { skip }, async () => {
  const marker = join(ws, "host-fallback-marker");
  const cases: { settings: Omit<CommandSandboxSettings, "version">; entitled?: boolean; command?: string; message: RegExp }[] = [
    { settings: vmProject({ network: "allowlist" }), message: /network allowlist is not available inside the VM/u },
    {
      settings: { ...vmProject({}), isolatedVm: { runnerPath: runner, kernelPath: join(base, "missing-kernel"), initialRamdiskPath: initramfs } },
      message: /configured Linux kernel is missing or unreadable/u,
    },
    { settings: { projects: vmProject({}).projects }, message: /no VM runner, Linux kernel and initramfs are configured/u },
    { settings: vmProject({}), entitled: false, message: /not signed with the com\.apple\.security\.virtualization entitlement/u },
    { settings: vmProject({}), command: `touch ${marker}; : ${"x".repeat(1_100_000)}`, message: /larger than the VM request limit/u },
  ];
  for (const entry of cases) {
    await clearRecords();
    await writeSettings(entry.settings);
    const adapter = newAdapter(entry.entitled ?? true);
    try {
      const output = await bashToolEntry
        .handler({ command: entry.command ?? `touch ${marker}` }, context(adapter))
        .catch((error: unknown) => ({ stderr: error instanceof Error ? error.message : String(error) }));
      assert.match(outputText(output), entry.message);
      assert.match(outputText(output), /was not run on this Mac/u);
      assert.deepEqual(await recorded(), [], "the runner was not started");
      assert.equal(existsSync(marker), false, "nothing ran on the host");
      assert.deepEqual(await settledRequestFolders(vmTmp), []);
    } finally {
      await adapter.close();
    }
  }
});

test("Full access and an escape request are refused for a VM project", { skip }, async () => {
  await clearRecords();
  const adapter = newAdapter();
  try {
    await writeSettings(vmProject({ mode: "full-access" }));
    await assert.rejects(
      bashToolEntry.handler({ command: "true" }, context(adapter)),
      /needs Read only or Workspace write; the command was not run/u,
    );
    await writeSettings(vmProject({}));
    await assert.rejects(
      bashToolEntry.handler({ command: "true", dangerouslyDisableSandbox: true }, context(adapter)),
      /cannot run outside it on this Mac/u,
    );
    await assert.rejects(
      terminalStartEntry.handler({ command: "sh", dangerouslyDisableSandbox: true }, context(adapter)),
      /cannot run outside it on this Mac/u,
    );
    assert.deepEqual(await recorded(), []);
  } finally {
    await adapter.close();
  }
});

test("the VM choice follows the exact workspace identity, never a matching path", { skip }, async () => {
  await clearRecords();
  // The VM choice is stored for the local path; a remote workspace at the same path is a different project.
  await writeSettings(vmProject({}));
  const adapter = newAdapter();
  try {
    const remote = context(adapter, { workspaceIdentity: "ssh://build-host/project" } as Partial<ToolExecutionContext>);
    await bashToolEntry.handler({ command: "true" }, remote);
    assert.deepEqual(await recorded(), [], "a remote identity does not inherit the local VM choice");
    // Keyed by the remote identity, the choice applies to that identity only.
    await writeSettings(vmProject({}, "ssh://build-host/project"));
    await bashToolEntry.handler({ command: "true" }, remote);
    assert.equal((await recorded()).length, 1);
    await clearRecords();
    await bashToolEntry.handler({ command: "true" }, context(adapter));
    assert.deepEqual(await recorded(), [], "the local path does not inherit the remote identity's choice");
  } finally {
    await adapter.close();
  }
});

test("cancelling a VM Bash command stops the runner process", { skip }, async () => {
  await clearRecords();
  await writeSettings(vmProject({}));
  const adapter = newAdapter();
  const controller = new AbortController();
  try {
    const running = bashToolEntry.handler({ command: "sleep 600" }, context(adapter, { abortSignal: controller.signal }));
    let pid: number | undefined;
    for (let attempt = 0; attempt < 100 && pid === undefined; attempt += 1) {
      const name = (await readdir(records)).find((entry) => entry.endsWith(".pid"));
      if (name) pid = Number(await readFile(join(records, name), "utf8"));
      else await new Promise((resolve) => setTimeout(resolve, 50));
    }
    assert.ok(pid, "the runner started");
    controller.abort();
    await running.catch(() => undefined);
    let alive = true;
    for (let attempt = 0; attempt < 100 && alive; attempt += 1) {
      try {
        process.kill(pid, 0);
        await new Promise((resolve) => setTimeout(resolve, 50));
      } catch {
        alive = false;
      }
    }
    assert.equal(alive, false, "the runner (and with it the VM) is gone");
    assert.deepEqual(await settledRequestFolders(vmTmp), []);
  } finally {
    await adapter.close();
  }
});

test("TerminalStart uses the same VM route with terminal dimensions and relays input", { skip }, async (t) => {
  await clearRecords();
  await writeSettings(vmProject({ mode: "workspace-write" }));
  const adapter = newAdapter();
  try {
    let started: { backgroundTaskId?: string; output?: string };
    try {
      started = (await terminalStartEntry.handler(
        { command: "python3", cols: 90, rows: 25, wait_for: "guest ran", timeout_ms: 5000 },
        context(adapter),
      )) as typeof started;
    } catch (error) {
      if (/not available in this build/u.test(String(error))) return t.skip("node-pty is not available");
      throw error;
    }
    assert.match(outputText(started), /guest ran: python3/u);
    const [record] = await recorded();
    assert.equal(record!.request.terminal, true);
    assert.equal(record!.request.columns, 90);
    assert.equal(record!.request.rows, 25);
    assert.equal(record!.request.command.environment.TERM, "dumb");
    assert.equal(record!.request.workspaceShares[0]!.readOnly, false);
    const terminalId = started.backgroundTaskId!;
    const written = await terminalWriteEntry.handler(
      { terminal_id: terminalId, input: "quit", wait_for: "guest got", timeout_ms: 5000 },
      context(adapter),
    );
    assert.match(outputText(written), /guest got: quit/u);
  } finally {
    await adapter.close();
  }
  assert.deepEqual(await settledRequestFolders(vmTmp), [], "the terminal's VM request is removed after it exits");
});
