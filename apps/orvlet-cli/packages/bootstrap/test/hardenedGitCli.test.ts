// The CLI's own Git (agent context, workflow reads, read-only agent tools, /review, the TUI branch,
// evaluation worktrees) against a repository that plants every vector of the git hardening audit
// (specs/git-hardening.md, "Verification"). A control run of plain Git proves the plant works.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { clearRepositoryGitProfileCache } from "@orvlet/shared/node/hardened-git";
import { createHostileRepository, type HostileRepository } from "../../../../../tests/support/hostileGitRepository.js";
import { resolveGitSnapshot } from "../../adapters/src/context/git-snapshot.js";
import { runGitCommand } from "../../cli/src/review/git-diff.js";
import { resolveWorkspaceGitBranch } from "../../cli/src/tui-workspace-git.js";
import { runReadOnlyGit } from "../../core/src/tool/git-read.js";
import { executeWorldRead } from "../src/app/workflow-world-read.js";
import { createEvaluationWorktree, readFileAtCommit, removeEvaluationWorktree } from "../src/evals/git.js";

interface PortRequest {
  command: { file: string; args: string[] };
  cwd: string;
  env?: { set?: Record<string, string>; unset?: string[] };
}

/** An execution port that runs exactly what it is handed, with the overlay applied. */
function recordingPort(seen: PortRequest[]) {
  return {
    async run(request: PortRequest) {
      seen.push(request);
      const env: NodeJS.ProcessEnv = { ...process.env };
      for (const key of request.env?.unset ?? []) delete env[key];
      Object.assign(env, request.env?.set ?? {});
      const result = spawnSync(request.command.file, request.command.args, { cwd: request.cwd, env });
      const stream = (buffer: Buffer | null) => ({ text: buffer?.toString("utf8") ?? "", bytes: buffer?.length ?? 0, truncated: false });
      return { status: "completed", exitCode: result.status ?? -1, stdout: stream(result.stdout), stderr: stream(result.stderr), durationMs: 0, timedOut: false, cancelled: false, startedAt: new Date(), completedAt: new Date() };
    },
  };
}

async function withRepository(run: (fixture: HostileRepository) => Promise<void>) {
  const fixture = await createHostileRepository();
  clearRepositoryGitProfileCache();
  try {
    await writeFile(join(fixture.repo, "a.txt"), "one\nchanged\n");
    await fixture.touchTracked();
    await run(fixture);
  } finally {
    await fixture.dispose();
  }
}

test("control: plain Git in the fixture runs the planted programs", async () => {
  await withRepository(async (fixture) => {
    await fixture.rawGit(["status", "--short"]);
    await fixture.rawGit(["log", "--oneline", "-n", "1"]);
    const log = await fixture.readLog();
    assert.ok(log.includes("fsmonitor") && log.includes("gpg"), log.join(","));
  });
});

test("the agent session snapshot runs no payload and passes no inherited GIT_* variable", async () => {
  await withRepository(async (fixture) => {
    process.env.GIT_DIR = join(fixture.root, "elsewhere");
    try {
      const snapshot = await resolveGitSnapshot(fixture.repo);
      assert.equal(snapshot.isGitRepository, true);
      assert.ok((snapshot.recentCommits ?? []).some((line) => line.includes("signed commit")));
      assert.ok((snapshot.gitStatusLines ?? []).some((line) => line.includes("a.txt")));
    } finally {
      delete process.env.GIT_DIR;
    }
    assert.deepEqual(await fixture.readLog(), []);
  });
});

test("workflow git reads and read-only agent tools hand the port a hardened command and run no payload", async () => {
  await withRepository(async (fixture) => {
    const seen: PortRequest[] = [];
    const port = recordingPort(seen);
    const deps = { executionPort: port, fileSystemPort: {} as never, cwd: fixture.repo } as never;
    await executeWorldRead(deps, "git-status", []);
    await executeWorldRead(deps, "git-diff", []);
    await executeWorldRead(deps, "git-log", [3]);
    await executeWorldRead(deps, "git-changed-files", []);
    const readOnly = await runReadOnlyGit(
      { executionPort: port, workspaceRoot: fixture.repo, traceId: "t", spanId: "s", sessionId: "x", toolCallId: "c" } as never,
      ["diff", "HEAD"],
      { toolName: "security_scan" },
    );
    assert.equal(readOnly.ok, true);
    for (const request of seen) {
      assert.ok(request.command.file.startsWith("/"), "an absolute Git");
      assert.ok(request.command.args.includes("--no-optional-locks"));
      assert.equal(request.env?.set?.GIT_CONFIG_NOSYSTEM, "1");
      assert.ok(Number(request.env?.set?.GIT_CONFIG_COUNT) > 10);
    }
    assert.deepEqual(await fixture.readLog(), []);
  });
});

test("/review, the TUI branch and evaluation worktrees run no payload", async () => {
  await withRepository(async (fixture) => {
    const diff = await runGitCommand(["diff", "HEAD"], fixture.repo);
    assert.equal(diff.code, 0);
    assert.match(diff.stdout, /changed/u);
    assert.equal(await resolveWorkspaceGitBranch({ workspaceDirectory: fixture.repo, timeoutMs: 10_000 }), "main");
    const worktree = join(fixture.root, "eval", "one");
    await createEvaluationWorktree(fixture.repo, worktree, "HEAD");
    assert.ok(await readFileAtCommit(fixture.repo, "HEAD", "a.txt"));
    assert.equal(await removeEvaluationWorktree(fixture.repo, worktree), null);
    assert.deepEqual(await fixture.readLog(), []);
  });
});
