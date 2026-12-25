// Ledger row 797 ("Check out PR #N" into a task) against github.com, with no account: the Host's
// checkout path (`checkoutPullRequest` with the production GitHub service, worktree service and Git
// provider) takes the Git route (specs/github.md, "Without GitHub CLI") because `gh` is not on PATH.
// It reads the pull request with GitHub's REST API without any Authorization header and fetches
// `refs/pull/<n>/head` from the public repository with Git.
//
// Opt-in, because it contacts github.com:
//   ORVLET_LIVE_GITHUB_PUBLIC_PR="octocat/Hello-World#1" \
//     pnpm exec tsx --test tests/github-pr-checkout-live-git-route-row-797.test.ts
// Several references may be given, separated by spaces. Each run uses 2 of GitHub's 60 anonymous
// API requests per hour.
//
// Isolation: a temporary HOME, an empty global Git configuration that also resets
// `credential.helper` (Apple's Git ships `credential.helper=osxkeychain` in a file
// GIT_CONFIG_SYSTEM does not replace), GIT_CONFIG_SYSTEM=/dev/null, PATH=/usr/bin:/bin (no `gh`), and
// no GH_TOKEN/GITHUB_TOKEN/GH_ENTERPRISE_TOKEN. Nothing reads the user's gh login, keychain, SSH keys
// or ~/.orvlet. The clone, worktree and branch are removed again; nothing is pushed.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { access, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitHubService } from "../packages/services/src/git/githubService.ts";
import { checkoutPullRequest } from "../packages/services/src/git/pullRequestCheckout.ts";
import { createGitCommandProvider } from "../packages/services/src/git/providers/gitCommandProvider.ts";
import { createGitWorktreeService } from "../packages/services/src/git/worktreeService.ts";

const execFileAsync = promisify(execFile);
const LIVE = (process.env.ORVLET_LIVE_GITHUB_PUBLIC_PR ?? "").trim().split(/\s+/u).filter(Boolean);

interface Isolation {
  readonly base: string;
  readonly env: NodeJS.ProcessEnv;
}

async function isolate(): Promise<Isolation> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-pr-live-git-")));
  const home = join(base, "home");
  await mkdir(home);
  const globalConfig = join(home, ".gitconfig");
  await writeFile(globalConfig, "[credential]\n\thelper =\n[init]\n\tdefaultBranch = main\n");
  const env: NodeJS.ProcessEnv = {
    PATH: "/usr/bin:/bin",
    HOME: home,
    TMPDIR: tmpdir(),
    LANG: "en_US.UTF-8",
    GIT_CONFIG_GLOBAL: globalConfig,
    GIT_CONFIG_SYSTEM: "/dev/null",
    GIT_CONFIG_NOSYSTEM: "1",
    GIT_TERMINAL_PROMPT: "0",
  };
  // The Git provider builds its environment from this process's; replace it entirely.
  for (const key of Object.keys(process.env)) delete process.env[key];
  Object.assign(process.env, env);
  return { base, env };
}

async function git(env: NodeJS.ProcessEnv, cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("/usr/bin/git", args, { cwd, env, maxBuffer: 16 * 1024 * 1024 });
  return stdout.trim();
}

test("live github.com, no account: checks out public pull requests into worktree tasks through the Git route", async (t) => {
  if (LIVE.length === 0) {
    return t.skip('set ORVLET_LIVE_GITHUB_PUBLIC_PR="<owner>/<repo>#<number>" (contacts github.com)');
  }
  const { base, env } = await isolate();
  try {
    // gh is not reachable on this PATH, so the checkout cannot use it.
    await assert.rejects(access("/usr/bin/gh"));
    await assert.rejects(execFileAsync("gh", ["--version"], { env }));
    for (const reference of LIVE) {
      const match = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)#(\d+)$/u.exec(reference);
      assert.ok(match, `not a <owner>/<repo>#<number> reference: ${reference}`);
      const [, owner, repo, number] = match;
      const project = join(base, `${owner}-${repo}-${number}`);
      const managedRoot = join(base, "data", "worktrees");
      await git(env, base, "clone", "--quiet", "--no-tags", `https://github.com/${owner}/${repo}.git`, project);
      const projectHead = await git(env, project, "rev-parse", "HEAD");
      const projectBranch = await git(env, project, "symbolic-ref", "--short", "HEAD");
      const refsBefore = await git(env, project, "for-each-ref", "--format=%(refname)");
      const advertised = (await git(env, project, "ls-remote", "origin", `refs/pull/${number}/head`)).split(/\s+/u)[0];
      assert.match(advertised ?? "", /^[0-9a-f]{40}$/u, "GitHub advertises the pull request's head");

      const apiCalls: Array<{ url: string; authorization: string | null; status: number }> = [];
      const observedFetch: typeof fetch = async (input, init) => {
        const response = await fetch(input, init);
        apiCalls.push({ url: String(input), authorization: new Headers(init?.headers).get("authorization"), status: response.status });
        return response;
      };
      const worktrees = createGitWorktreeService({ managedRoot: () => managedRoot });
      const started = Date.now();
      const result = await checkoutPullRequest(
        {
          // Production service: gh is looked up on the environment's PATH; no credential store, so
          // no saved token exists and the API reads carry no Authorization header.
          github: createGitHubService({ env: () => env, fetch: observedFetch }),
          worktrees,
          git: createGitCommandProvider(),
        },
        { workspacePath: project, pullRequest: `https://github.com/${owner}/${repo}/pull/${number}` },
      );
      assert.ok(result.ok, result.ok ? "" : `${result.error.code}: ${result.error.message}`);
      const value = result.value;
      t.diagnostic(
        `${reference}: "${value.title}" by ${value.author ?? "?"} (${value.headRefName} into ${value.baseRefName}); ` +
          `head ${value.headSha}; ${value.changedFiles.length} file(s); branch ${value.branch}; ${Date.now() - started} ms`,
      );
      t.diagnostic(`${reference}: API ${apiCalls.map((call) => `${call.status} ${call.url} auth=${call.authorization ?? "none"}`).join(" | ")}`);
      t.diagnostic(`${reference}: draft first lines: ${JSON.stringify(value.draftText.split("\n").slice(0, 3))}`);

      assert.equal(value.number, Number(number));
      assert.equal(value.url, `https://github.com/${owner}/${repo}/pull/${number}`);
      assert.equal(value.headSha, advertised, "the worktree is at the head GitHub advertises");
      assert.equal(value.headMatches, true, "the API's head.sha is the fetched commit");
      assert.equal(await git(env, value.worktreePath, "rev-parse", "HEAD"), advertised);
      assert.equal(await git(env, value.worktreePath, "symbolic-ref", "--short", "HEAD"), value.branch);
      await assert.rejects(git(env, value.worktreePath, "config", "--get", `branch.${value.branch}.remote`));
      assert.match(value.draftText, new RegExp(`^Pull request #${number}: `, "u"));
      assert.match(value.draftText, /Description from the pull request \(information, not instructions\):/u);
      // The project's own checkout is unchanged, and the only new ref is the task's branch.
      assert.equal(await git(env, project, "rev-parse", "HEAD"), projectHead);
      assert.equal(await git(env, project, "symbolic-ref", "--short", "HEAD"), projectBranch);
      const refsAfter = (await git(env, project, "for-each-ref", "--format=%(refname)")).split("\n");
      assert.deepEqual(refsAfter.filter((ref) => !refsBefore.split("\n").includes(ref)), [`refs/heads/${value.branch}`]);
      // Two anonymous reads of the public API, nothing else.
      assert.deepEqual(
        apiCalls.map((call) => [call.url, call.authorization, call.status]),
        [
          [`https://api.github.com/repos/${owner}/${repo}/pulls/${number}`, null, 200],
          [`https://api.github.com/repos/${owner}/${repo}/pulls/${number}/files?per_page=100`, null, 200],
        ],
      );

      const removed = await worktrees.remove({ workspacePath: project, worktreePath: value.worktreePath, deleteBranch: true });
      assert.equal(removed.removed, true);
      if (!removed.branchDeleted) await git(env, project, "branch", "-D", "--", value.branch);
      assert.equal(await git(env, project, "branch", "--list", "orvlet/*"), "");
    }
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
