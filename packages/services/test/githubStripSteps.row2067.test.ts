// Row 2067: the pull-request steps of the location strip against the real GitHub service, a real git
// repository with a GitHub remote URL, and a fake `gh` executable (nothing contacts GitHub).
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitHubService } from "../src/git/githubService.js";
import { mergeConfirmedPullRequest } from "../src/git/pullRequestMerge.js";

const run = promisify(execFile);

async function fixture() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-gh-strip-"));
  const repo = join(home, "repo");
  await run("git", ["init", "-q", "-b", "main", repo]);
  await run("git", ["-C", repo, "config", "user.email", "f@example.invalid"]);
  await run("git", ["-C", repo, "config", "user.name", "F"]);
  await writeFile(join(repo, "a.txt"), "a\n");
  await run("git", ["-C", repo, "add", "-A"]);
  await run("git", ["-C", repo, "commit", "-q", "-m", "init"]);
  await run("git", ["-C", repo, "remote", "add", "origin", "https://github.com/fixture/repo.git"]);
  const head = (await run("git", ["-C", repo, "rev-parse", "HEAD"])).stdout.trim();
  const log = join(home, "calls.log");
  const stateFile = join(home, "state.json");
  const state = { pr: { number: 7, title: "T", state: "OPEN", isDraft: true, url: "https://github.com/fixture/repo/pull/7", baseRefName: "main", headRefName: "main", headRefOid: head, baseRefOid: head, author: { login: "f" }, reviewDecision: "", mergeable: "MERGEABLE", mergeStateStatus: "CLEAN", updatedAt: "2026-10-26T00:00:00Z" }, checks: [{ name: "unit", workflow: "CI", bucket: "pass" }] };
  await writeFile(stateFile, JSON.stringify(state));
  const gh = join(home, "gh");
  await writeFile(
    gh,
    `#!/bin/sh
echo "$@" >> "${log}"
S="${stateFile}"
case "$1 $2" in
  "pr view") node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).pr))' "$S";;
  "pr checks") node -e 'console.log(JSON.stringify(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")).checks))' "$S";;
  "pr ready") node -e 'const f=process.argv[1];const s=JSON.parse(require("fs").readFileSync(f,"utf8"));s.pr.isDraft=false;require("fs").writeFileSync(f,JSON.stringify(s))' "$S";;
  "pr merge") node -e 'const f=process.argv[1];const s=JSON.parse(require("fs").readFileSync(f,"utf8"));s.pr.state="MERGED";require("fs").writeFileSync(f,JSON.stringify(s))' "$S";;
  *) exit 0;;
esac
`,
  );
  await chmod(gh, 0o755);
  const github = createGitHubService({ ghCommand: gh, env: () => ({ ...process.env, GH_CONFIG_DIR: join(home, "gh-config") }) });
  return { home, repo, head, log, stateFile, github };
}

test("Ready for review runs gh pr ready for that number and the pull request reads back as ready", async () => {
  const f = await fixture();
  try {
    const ready = await f.github.markPullRequestReady({ workspacePath: f.repo, number: 7 });
    assert.deepEqual(ready, { ok: true, value: { number: 7 } });
    assert.match(await readFile(f.log, "utf8"), /pr ready 7 --repo=github\.com\/fixture\/repo/u);
    const pr = await f.github.getPullRequest({ workspacePath: f.repo });
    assert.ok(pr.ok && pr.value && pr.value.isDraft === false && pr.value.number === 7);
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});

test("Merge needs the live head to equal the confirmed head and uses --match-head-commit", async () => {
  const f = await fixture();
  try {
    await f.github.markPullRequestReady({ workspacePath: f.repo, number: 7 });
    const moved = await mergeConfirmedPullRequest(f.github, { workspacePath: f.repo, number: 7, method: "squash", headSha: "d".repeat(40) });
    assert.equal(moved.ok, false, "a moved head is refused before gh pr merge");
    assert.equal((await readFile(f.log, "utf8")).includes("pr merge"), false);
    const merged = await mergeConfirmedPullRequest(f.github, { workspacePath: f.repo, number: 7, method: "squash", headSha: f.head });
    assert.deepEqual(merged, { ok: true, value: { number: 7 } });
    assert.match(await readFile(f.log, "utf8"), new RegExp(`pr merge 7 --repo=github\\.com/fixture/repo --squash --match-head-commit=${f.head}`, "u"));
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});

test("a draft or a failing check is refused by the Host even when the head matches", async () => {
  const f = await fixture();
  try {
    const draft = await mergeConfirmedPullRequest(f.github, { workspacePath: f.repo, number: 7, method: "merge", headSha: f.head });
    assert.equal(draft.ok, false, "a draft is not merged");
    await f.github.markPullRequestReady({ workspacePath: f.repo, number: 7 });
    const state = JSON.parse(await readFile(f.stateFile, "utf8"));
    state.checks = [{ name: "unit", workflow: "CI", bucket: "fail" }];
    await writeFile(f.stateFile, JSON.stringify(state));
    const failing = await mergeConfirmedPullRequest(f.github, { workspacePath: f.repo, number: 7, method: "merge", headSha: f.head });
    assert.equal(failing.ok, false, "failing checks are not merged");
    assert.equal((await readFile(f.log, "utf8")).includes("pr merge"), false);
  } finally {
    await rm(f.home, { recursive: true, force: true });
  }
});
