// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test tests/git-tags.row1641.test.ts
// Ledger row 1641 (specs/git-tags.md): create, delete and push tags through the Host's real Git
// service on a temporary repository whose only remote is a local bare repository. Git's global and
// system configuration are ignored so the user's settings never apply. Nothing leaves this Mac.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { promisify } from "node:util";
import test from "node:test";
import { createGitService } from "../packages/services/src/git/gitService.ts";

const exec = promisify(execFile);
process.env.GIT_CONFIG_GLOBAL = "/dev/null";
process.env.GIT_CONFIG_NOSYSTEM = "1";

async function git(cwd: string, ...args: string[]): Promise<string> {
  return (await exec("git", args, { cwd })).stdout.trim();
}

async function fixture(run: (paths: { work: string; remote: string; older: string; head: string }) => Promise<void>) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "orvlet-git-tags-")));
  const work = join(root, "work");
  const remote = join(root, "remote.git");
  try {
    await exec("git", ["init", "-q", "--bare", "-b", "main", remote]);
    await exec("git", ["init", "-q", "-b", "main", work]);
    await git(work, "config", "user.name", "Fixture Author");
    await git(work, "config", "user.email", "fixture@example.invalid");
    await git(work, "config", "commit.gpgsign", "false");
    await git(work, "config", "tag.gpgsign", "false");
    await git(work, "remote", "add", "origin", remote);
    await writeFile(join(work, "README.md"), "# Fixture\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "Initial commit");
    const older = await git(work, "rev-parse", "HEAD");
    await writeFile(join(work, "app.ts"), "export const answer = 42;\n");
    await git(work, "add", ".");
    await git(work, "commit", "-qm", "Add app");
    const head = await git(work, "rev-parse", "HEAD");
    await run({ work, remote, older, head });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

const remoteTags = async (remote: string) => (await git(remote, "tag", "--list")).split("\n").filter(Boolean);

test("an annotated tag on an older commit shows in git tag -n and the graph; a duplicate is refused", async () => {
  await fixture(async ({ work, older, head }) => {
    const service = createGitService();
    try {
      const created = await service.createTag({ workspacePath: work, name: "v0.1.0", commitId: older, message: "First fixture release" });
      assert.deepEqual(created, { name: "v0.1.0", commitId: older, annotated: true });
      assert.equal(await git(work, "cat-file", "-t", "refs/tags/v0.1.0"), "tag");
      assert.equal(await git(work, "rev-parse", "v0.1.0^{commit}"), older);
      assert.match(await git(work, "tag", "-n"), /^v0\.1\.0\s+First fixture release$/mu);

      const graph = await service.getCommitGraph({ workspacePath: work, maxCount: 10, skip: 0 });
      const tagged = graph.commits.find((commit) => commit.hash === older);
      assert.ok(tagged?.refs.some((ref) => ref.kind === "tag" && ref.name === "v0.1.0"), JSON.stringify(tagged?.refs));

      await assert.rejects(
        service.createTag({ workspacePath: work, name: "v0.1.0", commitId: head }),
        /A tag named v0\.1\.0 already exists\./u,
      );
      assert.equal(await git(work, "rev-parse", "v0.1.0^{commit}"), older, "the existing tag did not move");

      const light = await service.createTag({ workspacePath: work, name: "light", commitId: head });
      assert.equal(light.annotated, false);
      assert.equal(await git(work, "cat-file", "-t", "refs/tags/light"), "commit");
      const headCommit = await service.getHeadCommit({ workspacePath: work });
      assert.equal(headCommit.commitId, head);
    } finally {
      service.disposeAll();
    }
  });
});

test("invalid names, messages and commits are refused before Git writes", async () => {
  await fixture(async ({ work, older }) => {
    const service = createGitService();
    try {
      for (const name of ["", " v1", "-f", "refs/tags/x", "has space", "a..b", "bad~name", "end.lock", "x\u0007"]) {
        await assert.rejects(service.createTag({ workspacePath: work, name, commitId: older }), undefined, `name ${JSON.stringify(name)}`);
      }
      await assert.rejects(service.createTag({ workspacePath: work, name: "short", commitId: older.slice(0, 7) }));
      await assert.rejects(service.createTag({ workspacePath: work, name: "missing", commitId: "0".repeat(40) }), /not in this repository/u);
      await assert.rejects(service.createTag({ workspacePath: work, name: "long", commitId: older, message: "x".repeat(4_097) }));
      assert.equal(await git(work, "tag", "--list"), "", "no tag was created");
    } finally {
      service.disposeAll();
    }
  });
});

test("push sends only the chosen tag to a configured remote; delete is local only", async () => {
  await fixture(async ({ work, remote, older, head }) => {
    const service = createGitService();
    try {
      await service.createTag({ workspacePath: work, name: "v1", commitId: older, message: "One" });
      await service.createTag({ workspacePath: work, name: "v2", commitId: head });
      assert.deepEqual(await service.listTagRemotes({ workspacePath: work }), { remotes: ["origin"] });

      // Pushing the branch never sends tags.
      await service.push({ workspacePath: work });
      assert.deepEqual(await remoteTags(remote), [], "a branch push sent no tag");

      assert.deepEqual(await service.pushTag({ workspacePath: work, name: "v1", remote: "origin" }), { name: "v1", remote: "origin" });
      assert.deepEqual(await remoteTags(remote), ["v1"], "only the chosen tag reached the bare remote");
      assert.equal(await git(remote, "cat-file", "-t", "refs/tags/v1"), "tag");

      await assert.rejects(service.pushTag({ workspacePath: work, name: "v2", remote: remote }), /configured remote|Choose one/u);
      await assert.rejects(service.pushTag({ workspacePath: work, name: "v2", remote: "upstream" }), /not a configured remote/u);
      await assert.rejects(service.pushTag({ workspacePath: work, name: "nope", remote: "origin" }), /There is no tag named nope/u);
      assert.deepEqual(await remoteTags(remote), ["v1"]);

      const deleted = await service.deleteTag({ workspacePath: work, name: "v1" });
      assert.deepEqual(deleted, { name: "v1", commitId: older });
      assert.equal(await git(work, "tag", "--list", "v1"), "", "the local tag is gone");
      assert.deepEqual(await remoteTags(remote), ["v1"], "the remote tag was not touched");
      await assert.rejects(service.deleteTag({ workspacePath: work, name: "v1" }), /There is no tag named v1/u);
    } finally {
      service.disposeAll();
    }
  });
});
