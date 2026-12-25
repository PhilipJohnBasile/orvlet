import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, mkdir, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitLocalRepository } from "../src/git/gitLocalRepository.js";
import { createGitCliRepo } from "../src/git/repo/gitCliRepo.js";
import type { GitCommandProvider, GitCommandExecutionResult } from "../src/git/providers/gitCommandProvider.js";
const exec = promisify(execFile);

test("real repository paths preserve whitespace, Unicode, CR/LF and separate metadata boundaries", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-paths-")));
  try {
    for (const [index, name] of [(" repository " + String.fromCodePoint(0x6587) + " "), "repository\nsecond", "repository\r\nsecond"].entries()) {
      const cwd = join(root, name);
      const metadata = index === 0 ? join(root, (" metadata " + String.fromCodePoint(0x6587) + " ")) : join(cwd, ".git");
      await mkdir(cwd);
      await exec("git", ["init", "-q", ...(index === 0 ? ["--separate-git-dir", metadata] : []), cwd]);
      const repo = createGitCliRepo();
      const resolved = await repo.resolveRepository(cwd);
      assert.equal(resolved.repoRoot, cwd);
      assert.equal(resolved.workspaceInRepoPath, ".");
      assert.deepEqual(resolved.autoRefreshWatchPaths, [{ path: metadata, recursive: true }]);
      const relative = (" nested " + String.fromCodePoint(0x6587) + "\npart ");
      const child = join(cwd, relative); await mkdir(child);
      const nested = await repo.resolveRepository(child);
      assert.equal(nested.repoRoot, cwd);
      assert.equal(nested.workspaceInRepoPath, relative);
      assert.deepEqual(nested.autoRefreshWatchPaths, [{ path: metadata, recursive: true }]);
    }
    const empty = join(root, "not repository"); await mkdir(empty);
    assert.equal((await createGitCliRepo().resolveRepository(empty)).isRepository, false);
  } finally { await rm(root, { recursive: true, force: true }); }
});

function provider(overrides: Partial<GitCommandExecutionResult> = {}, unavailable = false) {
  const calls: string[] = [];
  const commandProvider: GitCommandProvider = {
    async resolveGitBinary() { return unavailable ? null : "/fixture/git"; },
    async run(options) {
      const option = options.args.at(-1)!; calls.push(option);
      const output: Record<string, string> = { "--show-toplevel": "/repo\n", "--show-prefix": "\n", "--absolute-git-dir": "/repo/.git\n", "--git-common-dir": ".git\n" };
      return { binaryPath: "/fixture/git", cwd: options.cwd, args: options.args, stdout: output[option]!, stderr: "", exitCode: 0, signal: null, durationMs: 0, timedOut: false, outputTruncated: false, ...overrides };
    },
  };
  return { calls, commandProvider };
}

test("path protocol refuses truncated, unterminated, NUL, empty and timed-out output", async () => {
  for (const overrides of [{ outputTruncated: true }, { timedOut: true }, { stdout: "/repo" }, { stdout: "\n" }, { stdout: "/bad\0path\n" }]) {
    const { commandProvider } = provider(overrides);
    await assert.rejects(createGitCliRepo({ commandProvider }).resolveRepository("/repo"));
  }
});

test("path discovery preserves shared in-flight requests and unavailable Git behavior", async () => {
  const { commandProvider, calls } = provider();
  const repo = createGitCliRepo({ commandProvider });
  const [one, two] = await Promise.all([repo.resolveRepository("/repo"), repo.resolveRepository("/repo")]);
  assert.deepEqual(one, two);
  assert.deepEqual(calls.sort(), ["--absolute-git-dir", "--git-common-dir", "--show-prefix", "--show-toplevel"]);
  const missing = provider({}, true);
  const result = await createGitCliRepo({ commandProvider: missing.commandProvider }).resolveRepository("/repo");
  assert.equal(result.isGitAvailable, false); assert.equal(result.isRepository, false);
  assert.equal(missing.calls.length, 0);
});


test("saved identity rejects a retargeted .git indirection while the old metadata remains", async () => {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-retarget-")));
  try {
    const workspace = join(root, "workspace"), other = join(root, "other");
    const originalMetadata = join(root, "original-metadata"), otherMetadata = join(root, "other-metadata");
    await exec("git", ["init", "-q", "--separate-git-dir", originalMetadata, workspace]);
    await exec("git", ["init", "-q", "--separate-git-dir", otherMetadata, other]);
    const resolve = createGitLocalRepository({ repo: createGitCliRepo(), operationName: "identity test", refreshLabel: "repository" });
    const captured = await resolve(workspace);
    await captured.assertIdentity(captured);
    await writeFile(join(workspace, ".git"), `gitdir: ${otherMetadata}\n`);
    await assert.rejects(captured.assertIdentity(captured), /repository changed/);
    await writeFile(join(workspace, ".git"), `gitdir: ${originalMetadata}\n`);
    await captured.assertIdentity(captured);
  } finally { await rm(root, { recursive: true, force: true }); }
});
