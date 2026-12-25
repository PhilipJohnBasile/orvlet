// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/subagent-isolation-git.test.ts
// specs/subagent-isolation.md: an isolated subagent of a worktree project works on a private copy of
// the Git folder. A sandboxed `git commit` in its clone does not move the original branch, a write
// into the original's shared Git folder is denied, and the copy is removed with the clone. Real git,
// real sandbox-exec, the real execution adapter.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createNodeExecutionAdapter } from "@orvlet/adapters/exec";
import type { ExecutionRequest } from "@orvlet/contracts";
import { prepareIsolatedSubagentWorkspace } from "../../core/src/subagent/isolation.ts";

const skip = process.platform !== "darwin" || !existsSync("/usr/bin/sandbox-exec") ? "needs macOS sandbox-exec" : false;
const run = promisify(execFile);
const git = (cwd: string, ...args: string[]) =>
  run("git", ["-C", cwd, "-c", "user.name=t", "-c", "user.email=t@example.invalid", ...args]).then(({ stdout }) => stdout.trim());

test("an isolated subagent of a worktree project commits to a private Git copy only", { skip, timeout: 120_000 }, async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-iso-git-")));
  const savedHome = process.env.HOME;
  process.env.HOME = join(base, "home");
  await mkdir(process.env.HOME, { recursive: true });
  try {
    const main = join(base, "main");
    await mkdir(main);
    await writeFile(join(main, "a.txt"), "one\n");
    await git(main, "init", "-q", "-b", "trunk");
    await git(main, "add", ".");
    await git(main, "commit", "-q", "-m", "base");
    const worktree = join(base, "wt");
    await git(main, "worktree", "add", "-q", "-b", "feature", worktree);
    const before = await git(main, "rev-parse", "feature");

    const executionPort = createNodeExecutionAdapter({ workspaceScope: { workspaceRoot: worktree }, outputRootDir: join(base, "exec") });
    const storageRoot = join(base, "storage");
    const isolated = await prepareIsolatedSubagentWorkspace({
      executionPort,
      workspaceRoot: worktree,
      storageRoot,
      childSessionId: "child-1",
    });
    const pointer = await readFile(join(isolated.root, ".git"), "utf8");
    assert.ok(pointer.includes(storageRoot), `the clone's .git points into its own storage: ${pointer}`);

    const request = (command: string): ExecutionRequest => ({
      command: { mode: "shell", command, shellProfile: "posix-bash" },
      cwd: isolated.root,
      timeoutMs: 60_000,
      outputLimit: { maxInlineBytes: 20_000, maxBufferBytes: 20_000, persistOutput: "none" },
      sandbox: { enabled: true, enforcement: { mode: "workspace-write", network: "off", workspaceRoot: isolated.root } },
    });
    const result = await isolated.executionPort.run(
      request(
        [
          "echo two >> a.txt",
          'git -c user.name=t -c user.email=t@example.invalid commit -q -am "from the subagent" && echo committed || echo commit-failed',
          `(echo x > '${join(main, ".git", "refs", "heads", "feature")}') 2>/dev/null && echo shared-written || echo shared-denied`,
        ].join("; "),
      ),
    );
    const out = `${result.stdout.text}${result.stderr.text}`;
    assert.match(out, /committed/u, out);
    assert.match(out, /shared-denied/u, out);
    assert.equal(await git(main, "rev-parse", "feature"), before, "the original branch did not move");
    assert.equal(await git(worktree, "status", "--porcelain"), "");

    await isolated.dispose();
    assert.equal(existsSync(join(storageRoot, "child-1")), false, "the clone and its Git copy are removed");
    await (executionPort as { close?: () => Promise<void> }).close?.();
  } finally {
    process.env.HOME = savedHome;
    await rm(base, { recursive: true, force: true });
  }
});
