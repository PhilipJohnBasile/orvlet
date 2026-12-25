// Run with: pnpm exec tsx --test packages/services/test/gitRemoteOrigins.row1854.test.ts
// Ledger row 1854: IGitService.getRemoteOrigins gives a repository's remotes as host/owner/repo keys, from a real
// repository, without credentials or raw addresses.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

test("remotes become keys; credentials, ports and .git are gone; non-network and non-repository folders give none", async () => {
  const restore = useFixtureGitEnvironment();
  const temp = await makeTempDir("orvlet-remote-origins-");
  try {
    const repo = await initRepo(join(temp.path, "repo"));
    await commitFiles(repo, "base", { "a.txt": "a\n" });
    await git(repo, "remote", "add", "origin", "https://x-access-token:ghp_SECRET@github.com/Acme/Widgets.git");
    await git(repo, "remote", "add", "upstream", "git@github.com:upstream/widgets.git");
    await git(repo, "remote", "add", "mirror", "ssh://git@git.example.com:2222/team/sub/widgets.git");
    await git(repo, "remote", "add", "local", "/srv/git/widgets.git");
    const service = createGitService();
    const result = await service.getRemoteOrigins({ workspacePath: repo });
    assert.deepEqual(
      [...result.origins].sort((left, right) => left.remote.localeCompare(right.remote)),
      [
        { remote: "mirror", origin: "git.example.com/team/sub/widgets" },
        { remote: "origin", origin: "github.com/acme/widgets" },
        { remote: "upstream", origin: "github.com/upstream/widgets" },
      ],
    );
    assert.ok(!JSON.stringify(result).includes("SECRET"), "no credential leaves the Host");
    // A subfolder of the repository answers for the repository.
    await mkdir(join(repo, "packages", "app"), { recursive: true });
    assert.equal((await service.getRemoteOrigins({ workspacePath: join(repo, "packages", "app") })).origins.length, 3);
    // No remote, and a folder that is not a repository.
    const lone = await initRepo(join(temp.path, "lone"));
    await commitFiles(lone, "base", { "a.txt": "a\n" });
    assert.deepEqual(await service.getRemoteOrigins({ workspacePath: lone }), { origins: [] });
    await mkdir(join(temp.path, "plain"));
    assert.deepEqual(await service.getRemoteOrigins({ workspacePath: join(temp.path, "plain") }), { origins: [] });
  } finally {
    restore();
    await temp.cleanup();
  }
});
