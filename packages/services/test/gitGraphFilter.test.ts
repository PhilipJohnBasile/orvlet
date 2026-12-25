// Git Graph filters, branch solo and upstream divergence against real repositories and a real local
// bare remote (specs/git-graph-filter.md).
import assert from "node:assert/strict";
import { join } from "node:path";
import test from "node:test";
import { createGitService } from "../src/git/gitService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const restoreEnv = useFixtureGitEnvironment();
test.after(restoreEnv);

async function graphSubjects(service: ReturnType<typeof createGitService>, repo: string, filter?: object, skip = 0, maxCount = 50) {
  const result = await service.getCommitGraph({ workspacePath: repo, maxCount, skip, ...(filter ? { filter } : {}) });
  return { subjects: result.commits.map((commit) => commit.subject), hasMore: result.hasMore };
}

test("author, message, path, date and branch solo filters are applied by Git, with paging", async () => {
  const dir = await makeTempDir("orvlet-graph-filter-");
  const repo = await initRepo(join(dir.path, "repo"));
  const service = createGitService();
  try {
    await commitFiles(repo, "init readme", { "README.md": "r\n" }, { date: "2024-01-01T10:00:00Z", author: "Alice" });
    await commitFiles(repo, "Add parser", { "src/parser.ts": "p\n" }, { date: "2024-02-01T10:00:00Z", author: "Bob" });
    await commitFiles(repo, "Fix parser bug", { "src/parser.ts": "p2\n" }, { date: "2024-03-01T10:00:00Z", author: "Alice" });
    await git(repo, "checkout", "-q", "-b", "feature");
    await commitFiles(repo, "feature work", { "src/feature.ts": "f\n" }, { date: "2024-04-01T10:00:00Z", author: "Carol" });
    await git(repo, "checkout", "-q", "main");
    await commitFiles(repo, "docs update", { "docs/guide.md": "g\n" }, { date: "2024-05-01T10:00:00Z", author: "Bob" });

    assert.equal((await graphSubjects(service, repo)).subjects.length, 5);
    assert.deepEqual((await graphSubjects(service, repo, { author: "alice" })).subjects, ["Fix parser bug", "init readme"]);
    assert.deepEqual((await graphSubjects(service, repo, { message: "PARSER" })).subjects, ["Fix parser bug", "Add parser"]);
    assert.deepEqual((await graphSubjects(service, repo, { path: "src/parser.ts" })).subjects, ["Fix parser bug", "Add parser"]);
    assert.deepEqual(
      (await graphSubjects(service, repo, { since: "2024-02-01", until: "2024-04-01" })).subjects.sort(),
      ["Add parser", "Fix parser bug", "feature work"],
    );
    assert.deepEqual((await graphSubjects(service, repo, { author: "bob", path: "docs" })).subjects, ["docs update"]);
    // Branch solo: only commits reachable from the chosen branch.
    const solo = await graphSubjects(service, repo, { refs: ["feature"] });
    assert.deepEqual(solo.subjects, ["feature work", "Fix parser bug", "Add parser", "init readme"]);
    assert.ok(!solo.subjects.includes("docs update"));
    // Paging keeps the filter.
    const page1 = await graphSubjects(service, repo, { refs: ["main"] }, 0, 2);
    const page2 = await graphSubjects(service, repo, { refs: ["main"] }, 2, 2);
    assert.deepEqual(page1, { subjects: ["docs update", "Fix parser bug"], hasMore: true });
    assert.deepEqual(page2.subjects, ["Add parser", "init readme"]);
    // A literal author string is not a regular expression.
    assert.deepEqual((await graphSubjects(service, repo, { author: "A.*e" })).subjects, []);

    await assert.rejects(service.getCommitGraph({ workspacePath: repo, filter: { path: "../outside" } }), /inside the repository/u);
    await assert.rejects(service.getCommitGraph({ workspacePath: repo, filter: { refs: ["gone"] } }), /no longer exists/u);
    await assert.rejects(service.getCommitGraph({ workspacePath: repo, filter: { refs: ["--all"] } }), /not a branch/u);
    await assert.rejects(service.getCommitGraph({ workspacePath: repo, filter: { since: "yesterday" } }), /2026-01-31/u);

    const refs = await service.getGraphRefs({ workspacePath: repo });
    assert.equal(refs.currentBranch, "main");
    assert.deepEqual(refs.refs.map((ref) => `${ref.kind}:${ref.name}`).sort(), ["branch:feature", "branch:main"]);
  } finally {
    await dir.cleanup();
  }
});

test("divergence against a real local bare remote: ahead, behind, equivalent patches, no upstream, detached", async () => {
  const dir = await makeTempDir("orvlet-divergence-");
  const remote = join(dir.path, "remote.git");
  const service = createGitService();
  try {
    await git(dir.path, "init", "-q", "--bare", "-b", "main", remote);
    const repo = await initRepo(join(dir.path, "repo"));
    await commitFiles(repo, "base", { "a.txt": "a\n" });
    await git(repo, "remote", "add", "origin", remote);
    await git(repo, "push", "-q", "-u", "origin", "main");
    const other = join(dir.path, "other");
    await git(dir.path, "clone", "-q", remote, other);

    let divergence = await service.getBranchDivergence({ workspacePath: repo });
    assert.equal(divergence.status, "ok");
    assert.equal(divergence.upstream, "origin/main");
    assert.equal(divergence.aheadCount + divergence.behindCount, 0);

    await commitFiles(repo, "local one", { "l1.txt": "1\n" });
    await commitFiles(repo, "shared change", { "s.txt": "same\n" });
    divergence = await service.getBranchDivergence({ workspacePath: repo });
    assert.deepEqual([divergence.aheadCount, divergence.behindCount], [2, 0]);

    await commitFiles(other, "remote one", { "r1.txt": "1\n" });
    await commitFiles(other, "shared change", { "s.txt": "same\n" });
    await git(other, "push", "-q", "origin", "main");
    await git(repo, "fetch", "-q", "origin");
    divergence = await service.getBranchDivergence({ workspacePath: repo });
    assert.deepEqual([divergence.aheadCount, divergence.behindCount], [2, 2]);
    assert.deepEqual(divergence.ahead.map((commit) => [commit.subject, commit.equivalent]), [["shared change", true], ["local one", false]]);
    assert.deepEqual(divergence.behind.map((commit) => [commit.subject, commit.equivalent]), [["shared change", true], ["remote one", false]]);
    assert.equal(divergence.mergeBaseCommitId, await git(repo, "merge-base", "HEAD", "origin/main"));

    await git(repo, "checkout", "-q", "-b", "untracked-branch");
    assert.equal((await service.getBranchDivergence({ workspacePath: repo })).status, "no-upstream");
    await git(repo, "checkout", "-q", "--detach");
    assert.equal((await service.getBranchDivergence({ workspacePath: repo })).status, "detached");
    const refs = await service.getGraphRefs({ workspacePath: repo });
    assert.ok(refs.refs.some((ref) => ref.kind === "remote" && ref.name === "origin/main"));
    assert.ok(!refs.refs.some((ref) => ref.name === "origin/HEAD" || ref.name === "origin"), "symbolic remote HEAD is omitted");
  } finally {
    await dir.cleanup();
  }
});
