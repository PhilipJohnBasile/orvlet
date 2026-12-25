// Real sandbox-exec runs through the execution adapter (macOS only).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/sandbox-macos.test.ts
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { createServer, type Server } from "node:http";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { promisify } from "node:util";
import type { ExecutionRequest, ExecutionResult } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";

const execFileAsync = promisify(execFile);
const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";

let base: string;
let ws: string;
let adapter: NodeExecutionAdapter;
let server: Server;
let serverUrl: string;

before(async () => {
  if (!supported) return;
  base = await mkdtemp(join(tmpdir(), "orvlet-sbx-real-"));
  ws = join(base, "ws");
  await execFileAsync("git", ["init", "-q", ws]);
  await execFileAsync("git", ["-C", ws, "-c", "user.name=t", "-c", "user.email=t@example.invalid", "commit", "-q", "--allow-empty", "-m", "base"]);
  adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec") });
  server = createServer((_request, response) => response.end("local-ok"));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  serverUrl = `http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/`;
});

after(async () => {
  if (!supported) return;
  await adapter.close?.();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await rm(base, { recursive: true, force: true });
});

function run(
  command: string,
  sandbox: { mode: "read-only" | "workspace-write"; network: "on" | "off" } | undefined,
): Promise<ExecutionResult> {
  const request: ExecutionRequest = {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: ws,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: sandbox
      ? { enabled: true, enforcement: { ...sandbox, workspaceRoot: ws } }
      : { enabled: true },
  };
  return adapter.run(request);
}

function output(result: ExecutionResult): string {
  return `${result.stdout.text}\n${result.stderr.text}`;
}

test("workspace write: a write inside the workspace succeeds", { skip }, async () => {
  const result = await run("echo inside > inside.txt && cat inside.txt && echo $ORVLET_COMMAND_SANDBOX", {
    mode: "workspace-write",
    network: "off",
  });
  assert.equal(result.exitCode, 0, output(result));
  assert.match(output(result), /inside\nworkspace-write/u);
  assert.equal(await readFile(join(ws, "inside.txt"), "utf8"), "inside\n");
});

test("workspace write: a write to the home folder is denied", { skip }, async () => {
  const target = join(homedir(), `.orvlet-sandbox-test-${process.pid}-${Date.now()}`);
  try {
    const result = await run(`touch '${target}'`, { mode: "workspace-write", network: "off" });
    assert.notEqual(result.exitCode, 0);
    assert.match(output(result), /Operation not permitted/iu);
    assert.equal(existsSync(target), false);
  } finally {
    await rm(target, { force: true });
  }
});

test("read only: a write inside the workspace is denied; temp writes work", { skip }, async () => {
  const denied = await run("echo x > readonly.txt", { mode: "read-only", network: "off" });
  assert.notEqual(denied.exitCode, 0);
  assert.match(output(denied), /Operation not permitted/iu);
  assert.equal(existsSync(join(ws, "readonly.txt")), false);
  const temp = await run('f="$(mktemp)" && echo ok > "$f" && cat "$f" && rm "$f"', {
    mode: "read-only",
    network: "off",
  });
  assert.equal(temp.exitCode, 0, output(temp));
  assert.match(output(temp), /ok/u);
});

test("network off denies a local server and name resolution; network on reaches the local server", { skip }, async () => {
  const off = await run(`/usr/bin/curl -sS -m 5 ${serverUrl}`, { mode: "workspace-write", network: "off" });
  assert.notEqual(off.exitCode, 0);
  assert.doesNotMatch(output(off), /local-ok/u);
  const dns = await run("/usr/bin/curl -sS -m 5 https://example.com -o /dev/null", {
    mode: "workspace-write",
    network: "off",
  });
  assert.notEqual(dns.exitCode, 0);
  assert.match(output(dns), /Could not resolve host/u);
  const on = await run(`/usr/bin/curl -sS -m 5 ${serverUrl}`, { mode: "workspace-write", network: "on" });
  assert.equal(on.exitCode, 0, output(on));
  assert.match(output(on), /local-ok/u);
});

test("git status and commit work in workspace write; hooks and config stay protected", { skip }, async () => {
  const result = await run(
    "echo change > tracked.txt && git add tracked.txt && git -c user.name=t -c user.email=t@example.invalid commit -q -m change && git status --short && git log --oneline | wc -l",
    { mode: "workspace-write", network: "off" },
  );
  assert.equal(result.exitCode, 0, output(result));
  assert.match(output(result), /\b2\b/u);
  const hook = await run("echo x > .git/hooks/pre-commit", { mode: "workspace-write", network: "off" });
  assert.notEqual(hook.exitCode, 0);
  assert.equal(existsSync(join(ws, ".git", "hooks", "pre-commit")), false);
  const config = await run("git config orvlet.test 1", { mode: "workspace-write", network: "off" });
  assert.notEqual(config.exitCode, 0);
  assert.match(output(config), /could not write config file|Operation not permitted/u);
});

test("npm and pnpm cache writes work in workspace write", { skip }, async () => {
  const pkgDir = join(base, "pkg");
  await execFileAsync("mkdir", ["-p", pkgDir]);
  await writeFile(join(pkgDir, "package.json"), JSON.stringify({ name: "orvlet-sandbox-fixture", version: "1.0.0" }));
  await execFileAsync("npm", ["pack", "-q", "--pack-destination", pkgDir], { cwd: pkgDir });
  const tarball = join(pkgDir, "orvlet-sandbox-fixture-1.0.0.tgz");
  await writeFile(join(ws, "package.json"), JSON.stringify({ name: "ws", version: "1.0.0", private: true }));

  const npm = await run(`npm cache add '${tarball}' && npm install --offline --no-audit --no-fund '${tarball}'`, {
    mode: "workspace-write",
    network: "off",
  });
  assert.equal(npm.exitCode, 0, output(npm));
  assert.ok((await stat(join(ws, "node_modules", "orvlet-sandbox-fixture"))).isDirectory());

  const pnpmAvailable = await execFileAsync("pnpm", ["--version"]).then(() => true, () => false);
  if (!pnpmAvailable) return;
  await rm(join(ws, "node_modules"), { recursive: true, force: true });
  await rm(join(ws, "package-lock.json"), { force: true });
  const pnpm = await run(`pnpm add --offline '${tarball}'`, { mode: "workspace-write", network: "off" });
  assert.equal(pnpm.exitCode, 0, output(pnpm));
  assert.ok(existsSync(join(ws, "node_modules", "orvlet-sandbox-fixture")));
});

test("the terminal host folder in the temp folder is out of reach, even with network on", { skip }, async () => {
  // specs/persistent-terminals.md: its token and socket start unsandboxed shells.
  const hostDir = join(base, "orvlet-th-501-0123456789ab");
  const sibling = join(base, "plain-temp");
  await execFileAsync("mkdir", ["-p", hostDir, sibling]);
  await writeFile(join(hostDir, "token"), "secret-token\n");
  await writeFile(join(sibling, "file"), "readable\n");
  const readable = await run(`cat '${join(sibling, "file")}' && touch '${join(sibling, "new")}'`, {
    mode: "workspace-write",
    network: "on",
  });
  assert.equal(readable.exitCode, 0, output(readable));
  const token = await run(`cat '${join(hostDir, "token")}'`, { mode: "workspace-write", network: "on" });
  assert.notEqual(token.exitCode, 0);
  assert.doesNotMatch(output(token), /secret-token/u);
  const write = await run(`ln -s /etc/hosts '${join(hostDir, "host.log")}'`, { mode: "workspace-write", network: "off" });
  assert.notEqual(write.exitCode, 0);
  await assert.rejects(stat(join(hostDir, "host.log")));
});

test("kept provider host folders are out of reach, even with network on", { skip }, async () => {
  // specs/persistent-provider-hosts.md: the attach record hands out the engine token.
  const hostDirs = [join(base, "settings", "run", "provider-hosts"), join(base, "orvlet-provider-0123456789abcdef")];
  for (const hostDir of hostDirs) {
    await execFileAsync("mkdir", ["-p", hostDir]);
    await writeFile(join(hostDir, "engine.json"), "attach-token\n");
    const token = await run(`cat '${join(hostDir, "engine.json")}'`, { mode: "workspace-write", network: "on" });
    assert.notEqual(token.exitCode, 0);
    assert.doesNotMatch(output(token), /attach-token/u);
  }
});

test("Orvlet's private state is out of reach of sandboxed commands, even with network on", { skip }, async () => {
  // specs/tool-approvals.md, "Orvlet's private state": the headless server's owner token and keys,
  // its short-socket fallback folder, and the credential store.
  const files = [
    join(base, "home", ".orvlet", "cli", "serve", "owner.token"),
    join(base, "orvlet-serve-501", "0123456789abcdef.txt"),
    join(base, "home", ".orvlet", "v2", "credentials.json"),
    join(base, "home", ".orvlet", "v2", "remote-control.json"),
    join(base, "home", ".orvlet", "v2", "messaging-channels.json"),
    join(base, "home", ".orvlet", "v2", "storage-encryption.json"),
    join(base, "userdata", "mcp-bridge", "bridge.json"),
  ];
  for (const file of files) {
    await execFileAsync("mkdir", ["-p", join(file, "..")]);
    await writeFile(file, "private-secret\n");
    const read = await run(`cat '${file}'`, { mode: "workspace-write", network: "on" });
    assert.notEqual(read.exitCode, 0);
    assert.doesNotMatch(output(read), /private-secret/u);
  }
});

test("without enforcement the command runs unconfined, as before", { skip }, async () => {
  const target = join(base, "outside.txt");
  const result = await run(`echo free > '${target}'`, undefined);
  assert.equal(result.exitCode, 0, output(result));
  assert.equal(await readFile(target, "utf8"), "free\n");
});
