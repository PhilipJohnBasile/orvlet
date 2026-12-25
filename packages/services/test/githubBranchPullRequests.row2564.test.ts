// `createPullRequestsForBranches` with a stateful fake gh: creation with base = parent, an
// idempotent second run, a base moved on an existing pull request, and a refusal for a branch that
// is not on the remote (specs/git-branch-stacks.md, "Pull requests"). No network is used.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  createGitHubService,
} from "../src/git/githubService.js";
import type { GitHubBranchPullRequestOutcome } from "@orvlet/shared";

const execFileAsync = promisify(execFile);

// A stateful fake gh. Its state file holds `{ "prs": [{ number, url, baseRefName, headRefName }] }`;
// every call is appended to the log. The shim runs Node so the JSON stays readable without jq.
const FAKE_GH_DRIVER = `
const fs = require("node:fs");
const args = process.argv.slice(2);
fs.appendFileSync(process.env.FAKE_GH_LOG, process.argv.slice(2).join(" ") + "\\n");
const statePath = process.env.FAKE_GH_STATE;
const state = JSON.parse(fs.readFileSync(statePath, "utf8") || '{"prs":[]}');
const save = () => fs.writeFileSync(statePath, JSON.stringify(state));
const flag = (name) => {
  const prefix = "--" + name + "=";
  const value = args.find((arg) => arg.startsWith(prefix));
  return value === undefined ? null : value.slice(prefix.length);
};
if (args[0] === "--version") { console.log("gh version 2.99.0 (fake)"); process.exit(0); }
if (args[0] === "pr" && args[1] === "list") {
  const head = flag("head");
  const open = state.prs.filter((pr) => !head || pr.headRefName === head);
  console.log(JSON.stringify(open.map((pr) => ({ number: pr.number, url: pr.url, baseRefName: pr.baseRefName }))));
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "create") {
  const number = 1 + Math.max(0, ...state.prs.map((pr) => pr.number));
  const pr = { number, url: "https://github.com/acme/widgets/pull/" + number, baseRefName: flag("base"), headRefName: flag("head") };
  state.prs.push(pr);
  save();
  console.log(pr.url);
  process.exit(0);
}
if (args[0] === "pr" && args[1] === "edit") {
  const number = Number(args[2]);
  const pr = state.prs.find((entry) => entry.number === number);
  if (!pr) { console.error("no such pull request"); process.exit(1); }
  const base = flag("base");
  if (base) pr.baseRefName = base;
  save();
  console.log(pr.url);
  process.exit(0);
}
console.error("unexpected: " + args.join(" "));
process.exit(2);
`;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout.trim();
}

async function fixture(run: (f: {
  repo: string;
  gh: ReturnType<typeof createGitHubService>;
  statePath: string;
  log: string;
}) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-stack-prs-github-")));
  const repo = join(base, "repo");
  const bin = join(base, "bin");
  const statePath = join(base, "gh-state.json");
  const log = join(base, "gh.log");
  try {
    await mkdir(repo);
    await mkdir(bin);
    await writeFile(join(bin, "gh-driver.cjs"), FAKE_GH_DRIVER);
    await writeFile(
      join(bin, "gh"),
      `#!/bin/sh\nexec "${process.execPath}" "${join(bin, "gh-driver.cjs")}" "$@"\n`,
    );
    await chmod(join(bin, "gh"), 0o755);
    await writeFile(
      statePath,
      JSON.stringify({
        prs: [
          {
            number: 102,
            url: "https://github.com/acme/widgets/pull/102",
            baseRefName: "main",
            headRefName: "stack-b",
          },
        ],
      }),
    );
    await writeFile(log, "");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "base");
    await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
    for (const [branch, baseBranch, message] of [
      ["stack-a", "main", "Alpha work"],
      ["stack-b", "stack-a", "Beta work"],
    ] as const) {
      await git(repo, "switch", "-q", "-c", branch, baseBranch);
      await git(repo, "commit", "-q", "--allow-empty", "-m", message);
      // A pushed branch: upstream configured and the remote-tracking ref at HEAD.
      await git(repo, "update-ref", `refs/remotes/origin/${branch}`, "HEAD");
      await git(repo, "config", `branch.${branch}.remote`, "origin");
      await git(repo, "config", `branch.${branch}.merge`, `refs/heads/${branch}`);
    }
    await git(repo, "switch", "-q", "main");
    const gh = createGitHubService({
      env: () => ({
        ...process.env,
        PATH: `${bin}:/usr/bin:/bin`,
        FAKE_GH_STATE: statePath,
        FAKE_GH_LOG: log,
      }),
    });
    await run({ repo, gh, statePath, log });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

const entries = [
  { head: "stack-a", base: "main", title: "Alpha work", body: "Part of the main stack.\n" },
  { head: "stack-b", base: "stack-a", title: "Beta work", body: "Part of the main stack.\n" },
];

test("creates the missing pull request, then moves the existing one to the stack base", async () => {
  await fixture(async ({ repo, gh, statePath, log }) => {
    const first = await gh.createPullRequestsForBranches({
      workspacePath: repo,
      entries,
      draft: true,
    });
    assert.equal(first.ok, true);
    if (!first.ok) return;
    assert.deepEqual(
      first.value.map((entry: GitHubBranchPullRequestOutcome) => [
        entry.head,
        entry.base,
        entry.action,
        entry.number,
      ]),
      [
        ["stack-a", "main", "created", 103],
        ["stack-b", "stack-a", "updated", 102],
      ],
    );
    const logAfterFirst = await readFile(log, "utf8");
    assert.match(
      logAfterFirst,
      /--base=main --head=stack-a --draft/u,
      "stack-a opens with main as its base",
    );
    assert.match(
      logAfterFirst,
      /pr edit 102 --repo=github\.com\/acme\/widgets --base=stack-a/u,
      "the existing pull request of stack-b moves to its stack base",
    );
    assert.doesNotMatch(
      logAfterFirst,
      /pr create[^\n]*--head=stack-b/u,
      "no duplicate pull request is opened",
    );

    const state = JSON.parse(await readFile(statePath, "utf8"));
    assert.deepEqual(
      state.prs.map((pr: { headRefName: string; baseRefName: string }) => [
        pr.headRefName,
        pr.baseRefName,
      ]),
      [
        ["stack-b", "stack-a"],
        ["stack-a", "main"],
      ],
    );

    // A second run changes nothing.
    const second = await gh.createPullRequestsForBranches({
      workspacePath: repo,
      entries,
      draft: true,
    });
    assert.equal(second.ok, true);
    if (!second.ok) return;
    assert.deepEqual(
      second.value.map((entry: GitHubBranchPullRequestOutcome) => entry.action),
      ["unchanged", "unchanged"],
    );
  });
});

test("a branch that is not on the remote is refused before its pull request is opened", async () => {
  await fixture(async ({ repo, gh, log }) => {
    await git(repo, "update-ref", "-d", "refs/remotes/origin/stack-b");
    const result = await gh.createPullRequestsForBranches({
      workspacePath: repo,
      entries: [entries[1]!],
      draft: false,
    });
    assert.equal(result.ok, false);
    if (result.ok) return;
    assert.match(result.error.message, /Push stack-b before opening its pull request\./u);
    assert.doesNotMatch(await readFile(log, "utf8"), /pr create/u);
  });
});
