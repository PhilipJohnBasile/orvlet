// Deny-read rules for shell commands (specs/command-sandbox.md, "Deny-read rules"; ledger row 1739):
// real sandbox-exec runs through the execution adapter (macOS only).
// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/deny-read-seatbelt-v537.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after, before } from "node:test";
import type { ExecutionRequest, ExecutionResult } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";

const supported = process.platform === "darwin" && existsSync("/usr/bin/sandbox-exec");
const skip = supported ? false : "macOS sandbox-exec is not available";

let base: string;
let ws: string;
let outsideFile: string;
let adapter: NodeExecutionAdapter;

before(async () => {
  if (!supported) return;
  // Not realpath'd on purpose: tmpdir() is below /var, which Seatbelt sees as /private/var.
  base = await mkdtemp(join(tmpdir(), "orvlet-deny-read-"));
  ws = join(base, "ws");
  await mkdir(join(ws, "config"), { recursive: true });
  await writeFile(join(ws, "config", "prod.env"), "TOKEN=secret-value\n");
  await writeFile(join(ws, "README.md"), "readable\n");
  outsideFile = join(base, "private-notes.txt");
  await writeFile(outsideFile, "private-value\n");
  adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec") });
});

after(async () => {
  if (!supported) return;
  await adapter.close?.();
  await rm(base, { recursive: true, force: true });
});

function run(command: string, sandboxed: boolean): Promise<ExecutionResult> {
  const denyRead = { entries: ["**/*.env", outsideFile], workspaceRoots: [ws] };
  const request: ExecutionRequest = {
    command: { mode: "shell", command, shellProfile: "posix-bash" },
    cwd: ws,
    timeoutMs: 60_000,
    outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "on_truncate" },
    sandbox: sandboxed
      ? { enabled: true, enforcement: { mode: "workspace-write", network: "off", workspaceRoot: ws }, denyRead }
      : // Full access with the private-state guard turned off: the deny-read rules still apply.
        { enabled: true, denyRead },
  };
  return adapter.run(request);
}

function output(result: ExecutionResult): string {
  return `${result.stdout.text}\n${result.stderr.text}`;
}

for (const sandboxed of [true, false]) {
  const label = sandboxed ? "sandboxed" : "Full access";
  test(`${label}: a command cannot read a file a deny-read glob covers`, { skip }, async () => {
    const result = await run("cat config/prod.env", sandboxed);
    assert.notEqual(result.exitCode, 0, output(result));
    assert.match(output(result), /Operation not permitted/iu);
    assert.doesNotMatch(output(result), /secret-value/u);
  });

  test(`${label}: a command cannot read an exact deny-read path`, { skip }, async () => {
    const result = await run(`cat '${outsideFile}'`, sandboxed);
    assert.notEqual(result.exitCode, 0, output(result));
    assert.match(output(result), /Operation not permitted/iu);
    assert.doesNotMatch(output(result), /private-value/u);
  });

  test(`${label}: other files stay readable`, { skip }, async () => {
    const result = await run("cat README.md && ls config", sandboxed);
    assert.equal(result.exitCode, 0, output(result));
    assert.match(output(result), /readable/u);
    // Names are listed (reading the folder is not reading the file).
    assert.match(output(result), /prod\.env/u);
  });
}
