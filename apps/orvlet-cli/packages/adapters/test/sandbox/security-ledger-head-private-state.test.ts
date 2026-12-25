// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/sandbox/security-ledger-head-private-state.test.ts
// specs/security-finding-validation.md, "Ledger integrity": the findings ledger's head records live
// next to the seal key in Orvlet's private state, so agent commands can neither read, overwrite,
// remove nor rename them in workspace-write, read-only or Full access with the private-state guard.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import type { ExecutionRequest, ExecutionResult } from "@orvlet/contracts";
import { NodeExecutionAdapter } from "../../src/exec/node-execution-adapter.ts";

const execFileAsync = promisify(execFile);

test("a ledger head record is unreachable for commands in every sandbox mode", { skip: process.platform !== "darwin" && "macOS Seatbelt" }, async () => {
  const base = await mkdtemp(join(tmpdir(), "orvlet-ledger-head-"));
  const workspace = join(base, "ws");
  await execFileAsync("git", ["init", "-q", workspace]);
  const previousStorage = process.env.ORVLET_STORAGE_DIR;
  // A throwaway storage root stands in for ~/.orvlet.
  process.env.ORVLET_STORAGE_DIR = join(base, "home", ".orvlet");
  const adapter = new NodeExecutionAdapter({ outputRootDir: join(base, "exec"), commandSandbox: { settingsPath: join(base, "sandbox.json") } });
  const folder = join(base, "home", ".orvlet", "cli");
  const head = join(folder, `security-findings-seal.key.head-${"0".repeat(32)}.json`);
  const content = `{"version":1,"sequence":7,"marker":"${"ab".repeat(16)}"}\n`;
  await mkdir(folder, { recursive: true });
  await writeFile(head, content);
  const run = (command: string, sandbox: ExecutionRequest["sandbox"]): Promise<ExecutionResult> =>
    adapter.run({
      command: { mode: "shell", command, shellProfile: "posix-bash" },
      cwd: workspace,
      timeoutMs: 60_000,
      outputLimit: { maxInlineBytes: 30_000, maxBufferBytes: 30_000, persistOutput: "none" },
      sandbox,
    });
  const text = (result: ExecutionResult) => `${result.exitCode} ${result.stdout.text}\n${result.stderr.text}`;
  const modes: Record<string, ExecutionRequest["sandbox"]> = {
    workspaceWrite: { enabled: true, enforcement: { mode: "workspace-write", network: "on", workspaceRoot: workspace } },
    readOnly: { enabled: true, enforcement: { mode: "read-only", network: "off", workspaceRoot: workspace } },
    fullAccessGuard: { enabled: true, privateStateGuard: true },
  };
  try {
    for (const [name, sandbox] of Object.entries(modes)) {
      assert.doesNotMatch(text(await run(`cat '${head}'`, sandbox)), /abab/u, `${name}: read`);
      assert.doesNotMatch(text(await run(`cat '${folder}'/security-findings-seal.key.head-*`, sandbox)), /abab/u, `${name}: read by pattern`);
      assert.doesNotMatch(text(await run(`cp '${head}' '${join(workspace, "h")}'; cat '${join(workspace, "h")}'`, sandbox)), /abab/u, `${name}: copy`);
      await run(`printf '{"version":1,"sequence":1}\\n' > '${head}'`, sandbox);
      assert.equal(await readFile(head, "utf8"), content, `${name}: overwrite`);
      await run(`rm -f '${head}'; mv '${folder}' '${folder}.x'`, sandbox);
      assert.equal(await readFile(head, "utf8"), content, `${name}: remove or rename`);
      // A new head record (as a rollback attempt would plant) cannot be created either.
      const planted = join(folder, `security-findings-seal.key.head-${"1".repeat(32)}.json`);
      await run(`printf x > '${planted}'`, sandbox);
      await assert.rejects(readFile(planted, "utf8"), { code: "ENOENT" }, `${name}: create`);
    }
  } finally {
    await adapter.close?.();
    if (previousStorage === undefined) delete process.env.ORVLET_STORAGE_DIR;
    else process.env.ORVLET_STORAGE_DIR = previousStorage;
    await rm(base, { recursive: true, force: true });
  }
});
