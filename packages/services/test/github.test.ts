import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import {
  classifyGhFailure,
  createGitHubService,
  gitHubApiBase,
  parseGitHubRemoteUrl,
  redactGitHubSecrets,
  type GitHubCredentialStore,
} from "../src/git/githubService.js";

const execFileAsync = promisify(execFile);

// A stand-in for the GitHub CLI. FAKE_GH_MODE selects the behavior; every call is appended to FAKE_GH_LOG.
const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
printf 'GH_HOST=%s PROMPT=%s NOTIFIER=%s\\n' "$GH_HOST" "$GH_PROMPT_DISABLED" "$GH_NO_UPDATE_NOTIFIER" >> "$FAKE_GH_LOG"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
case "$FAKE_GH_MODE" in
  auth) echo "To get started with GitHub CLI, please run:  gh auth login" >&2; exit 4 ;;
  ratelimit) echo "HTTP 403: API rate limit exceeded for user ID 1. (https://api.github.com/graphql)" >&2; exit 1 ;;
  leak) echo "error: bad token ghp_abcdefghijklmnopqrstuvwxyz0123456789" >&2; exit 1 ;;
esac
case "$1 $2" in
  "pr view")
    if [ "$FAKE_GH_MODE" = "nopr" ]; then echo 'no pull requests found for branch "feature"' >&2; exit 1; fi
    printf '{"number":7,"title":"Add widgets","state":"%s","isDraft":true,"url":"https://github.com/acme/widgets/pull/7","baseRefName":"main","headRefName":"feature","headRefOid":"%s","author":{"login":"octo"},"reviewDecision":"REVIEW_REQUIRED","mergeable":"MERGEABLE","updatedAt":"2026-01-01T00:00:00Z"}\n' "\${FAKE_GH_PR_STATE:-OPEN}" "\${FAKE_GH_HEAD:-}"
    exit 0 ;;
  "pr checks")
    echo '[{"name":"build","state":"SUCCESS","bucket":"pass","link":"https://ci/1","workflow":"CI","startedAt":"a","completedAt":"b","description":""},{"name":"test","state":"IN_PROGRESS","bucket":"pending","link":"","workflow":"CI","startedAt":"a","completedAt":"","description":""}]'
    exit 8 ;;
  "pr create")
    echo "https://github.com/acme/widgets/pull/7"; exit 0 ;;
  "pr edit")
    exit 0 ;;
esac
if [ "$1" = "api" ] && [ "$2" = "--method=POST" ]; then
  cat >> "$FAKE_GH_LOG"
  printf '\\n' >> "$FAKE_GH_LOG"
  echo '{"id":99,"state":"APPROVED","html_url":"https://github.com/acme/widgets/pull/7#pullrequestreview-99"}'
  exit 0
fi
if [ "$1" = "api" ]; then
  echo '[{"id":11,"user":{"login":"rev"},"path":"src/a.ts","line":12,"start_line":null,"diff_hunk":"@@ -1 +1 @@","body":"Please rename","html_url":"https://github.com/acme/widgets/pull/7#discussion_r11","created_at":"2026-01-01T00:00:00Z"}]'
  exit 0
fi
echo "unexpected: $*" >&2; exit 2
`;

async function git(cwd: string, ...args: string[]): Promise<string> {
  const { stdout } = await execFileAsync("git", args, { cwd });
  return stdout;
}

interface Fixture {
  repo: string;
  binDir: string;
  emptyDir: string;
  log: string;
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-github-test-")));
  const repo = join(base, "repo");
  const binDir = join(base, "bin");
  const emptyDir = join(base, "empty");
  const log = join(base, "gh.log");
  try {
    await mkdir(repo);
    await mkdir(binDir);
    await mkdir(emptyDir);
    await writeFile(join(binDir, "gh"), FAKE_GH);
    await chmod(join(binDir, "gh"), 0o755);
    await writeFile(log, "");
    await git(repo, "init", "-q", "-b", "main");
    await git(repo, "config", "user.name", "Test");
    await git(repo, "config", "user.email", "test@example.invalid");
    await git(repo, "config", "commit.gpgsign", "false");
    await git(repo, "commit", "-q", "--allow-empty", "-m", "initial");
    await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
    await git(repo, "switch", "-q", "-c", "feature");
    // A pushed branch: upstream configured and the remote-tracking ref at HEAD.
    await git(repo, "update-ref", "refs/remotes/origin/feature", "HEAD");
    await git(repo, "config", "branch.feature.remote", "origin");
    await git(repo, "config", "branch.feature.merge", "refs/heads/feature");
    await run({ repo, binDir, emptyDir, log });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function serviceFor(
  fixture: Fixture,
  mode: string,
  extra?: { path?: string; store?: GitHubCredentialStore; fetch?: typeof fetch; env?: Record<string, string> },
) {
  return createGitHubService({
    env: () => ({
      ...process.env,
      PATH: extra?.path ?? `${fixture.binDir}:/usr/bin:/bin`,
      FAKE_GH_MODE: mode,
      FAKE_GH_LOG: fixture.log,
      ...extra?.env,
    }),
    ...(extra?.store ? { credentialStore: extra.store } : {}),
    ...(extra?.fetch ? { fetch: extra.fetch } : {}),
  });
}

function memoryStore(initial: Record<string, string> = {}): GitHubCredentialStore & { data: Record<string, string> } {
  const data = { ...initial };
  return {
    data,
    async load(key) {
      return data[key] ?? null;
    },
    async save(key, value) {
      data[key] = value;
    },
    async delete(key) {
      delete data[key];
    },
  };
}

test("parses GitHub and GitHub Enterprise remotes", () => {
  assert.deepEqual(parseGitHubRemoteUrl("https://github.com/acme/widgets.git"), {
    host: "github.com",
    owner: "acme",
    repo: "widgets",
    remoteName: "origin",
    isEnterprise: false,
  });
  assert.equal(parseGitHubRemoteUrl("git@github.com:acme/widgets.git")?.repo, "widgets");
  assert.equal(parseGitHubRemoteUrl("ssh://git@ssh.github.com:443/acme/widgets.git")?.host, "github.com");
  const enterprise = parseGitHubRemoteUrl("https://git.corp.example/team/tool", "upstream");
  assert.equal(enterprise?.isEnterprise, true);
  assert.equal(enterprise?.remoteName, "upstream");
  assert.equal(gitHubApiBase("git.corp.example"), "https://git.corp.example/api/v3");
  assert.equal(gitHubApiBase("github.com"), "https://api.github.com");
  assert.equal(parseGitHubRemoteUrl("file:///tmp/repo.git"), null);
  assert.equal(parseGitHubRemoteUrl("https://github.com/only-owner"), null);
});

test("redacts tokens and classifies gh failures", () => {
  assert.equal(redactGitHubSecrets("x ghp_abcdefghijklmnopqrstuvwxyz y"), "x [redacted] y");
  assert.equal(redactGitHubSecrets("github_pat_11ABCDEFGHIJKLMNOPQRSTUV_xyz"), "[redacted]");
  assert.equal(classifyGhFailure("please run: gh auth login", 4).code, "auth");
  assert.equal(classifyGhFailure("HTTP 403: API rate limit exceeded", 1).code, "rate-limited");
  assert.equal(classifyGhFailure("dial tcp: lookup api.github.com: no such host", 1).code, "network");
});

test("reads the pull request, checks and review comments through gh", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture, "ok");
    const status = await service.getStatus({ workspacePath: fixture.repo });
    assert.equal(status.ok, true);
    if (status.ok) {
      assert.equal(status.value.method, "gh");
      assert.equal(status.value.repository?.owner, "acme");
      assert.equal(status.value.branchName, "feature");
    }

    const pr = await service.getPullRequest({ workspacePath: fixture.repo });
    assert.equal(pr.ok, true);
    if (pr.ok) {
      assert.equal(pr.value?.number, 7);
      assert.equal(pr.value?.state, "open");
      assert.equal(pr.value?.isDraft, true);
      assert.equal(pr.value?.author, "octo");
    }

    const checks = await service.getChecks({ workspacePath: fixture.repo, number: 7 });
    assert.equal(checks.ok, true, "a pending exit code (8) still yields the JSON list");
    if (checks.ok) assert.deepEqual(checks.value.map((check) => check.state), ["pass", "pending"]);

    const comments = await service.getReviewComments({ workspacePath: fixture.repo, number: 7 });
    assert.equal(comments.ok, true);
    if (comments.ok) {
      assert.equal(comments.value[0]?.path, "src/a.ts");
      assert.equal(comments.value[0]?.line, 12);
      assert.equal(comments.value[0]?.body, "Please rename");
    }

    const log = await readFile(fixture.log, "utf8");
    assert.match(log, /pr view feature --repo=github.com\/acme\/widgets/);
    assert.match(log, /api --hostname=github.com repos\/acme\/widgets\/pulls\/7\/comments/);
    assert.match(log, /GH_HOST=github.com PROMPT=1 NOTIFIER=1/);
  });
});

test("creates a pull request only for a pushed branch and passes the confirmed fields", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture, "ok");
    const created = await service.createPullRequest({
      workspacePath: fixture.repo,
      title: "--Add widgets",
      body: "Body text",
      base: "main",
      draft: true,
    });
    assert.equal(created.ok, true);
    const log = await readFile(fixture.log, "utf8");
    assert.match(log, /pr create --repo=github.com\/acme\/widgets --title=--Add widgets --body=Body text --base=main --head=feature --draft/);

    await git(fixture.repo, "commit", "-q", "--allow-empty", "-m", "unpushed");
    const unpushed = await service.createPullRequest({
      workspacePath: fixture.repo,
      title: "t",
      body: "",
      base: "main",
      draft: false,
    });
    assert.equal(unpushed.ok, false);
    if (!unpushed.ok) assert.match(unpushed.error.message, /Push your branch/);
  });
});

test("reports that no pull request exists", async () => {
  await withFixture(async (fixture) => {
    const pr = await serviceFor(fixture, "nopr").getPullRequest({ workspacePath: fixture.repo });
    assert.deepEqual(pr, { ok: true, value: null });
  });
});

test("without gh and without a token the result is not-configured", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture, "ok", { path: fixture.emptyDir, store: memoryStore() });
    const status = await service.getStatus({ workspacePath: fixture.repo });
    assert.equal(status.ok, true);
    if (status.ok) {
      assert.equal(status.value.ghInstalled, false);
      assert.equal(status.value.method, null);
    }
    const pr = await service.getPullRequest({ workspacePath: fixture.repo });
    assert.equal(pr.ok, false);
    if (!pr.ok) {
      assert.equal(pr.error.code, "not-configured");
      assert.equal(pr.error.message, "Install GitHub CLI or add a token.");
    }
  });
});

test("gh authentication errors and rate limits are reported, not retried", async () => {
  await withFixture(async (fixture) => {
    const auth = await serviceFor(fixture, "auth").getPullRequest({ workspacePath: fixture.repo });
    assert.equal(auth.ok, false);
    if (!auth.ok) assert.equal(auth.error.code, "auth");

    await writeFile(fixture.log, "");
    const limited = await serviceFor(fixture, "ratelimit").getChecks({ workspacePath: fixture.repo, number: 7 });
    assert.equal(limited.ok, false);
    if (!limited.ok) assert.equal(limited.error.code, "rate-limited");
    const calls = (await readFile(fixture.log, "utf8")).split("\n").filter((line) => line.startsWith("pr checks"));
    assert.equal(calls.length, 1, "no silent retry");

    const leak = await serviceFor(fixture, "leak").getPullRequest({ workspacePath: fixture.repo });
    assert.equal(leak.ok, false);
    if (!leak.ok) assert.equal(leak.error.message.includes("ghp_"), false);
  });
});

test("uses a saved token when gh is unavailable, and reports its rate limit", async () => {
  await withFixture(async (fixture) => {
    const store = memoryStore();
    const requests: Array<{ url: string; auth: string | null }> = [];
    let limit = false;
    const fakeFetch: typeof fetch = async (input, init) => {
      const headers = new Headers(init?.headers);
      requests.push({ url: String(input), auth: headers.get("authorization") });
      if (limit) {
        return new Response(JSON.stringify({ message: "API rate limit exceeded" }), {
          status: 403,
          headers: { "x-ratelimit-remaining": "0", "x-ratelimit-reset": "1893456000" },
        });
      }
      return new Response(
        JSON.stringify([{ number: 3, title: "T", state: "closed", merged_at: "x", draft: false, html_url: "u", base: { ref: "main" }, head: { ref: "feature" }, user: { login: "a" } }]),
        { status: 200 },
      );
    };
    const service = serviceFor(fixture, "ok", { path: fixture.emptyDir, store, fetch: fakeFetch });
    const saved = await service.saveToken({ workspacePath: fixture.repo, token: " ghp_abcdefghijklmnopqrstuvwxyz " });
    assert.deepEqual(saved, { ok: true, value: { host: "github.com" } });
    assert.equal(store.data["github:token:github.com"], "ghp_abcdefghijklmnopqrstuvwxyz");

    const pr = await service.getPullRequest({ workspacePath: fixture.repo });
    assert.equal(pr.ok, true);
    if (pr.ok) assert.equal(pr.value?.state, "merged");
    assert.equal(requests[0]?.url, "https://api.github.com/repos/acme/widgets/pulls?head=acme%3Afeature&state=all&per_page=1");
    assert.equal(requests[0]?.auth, "Bearer ghp_abcdefghijklmnopqrstuvwxyz");

    limit = true;
    const limited = await service.getPullRequest({ workspacePath: fixture.repo });
    assert.equal(limited.ok, false);
    if (!limited.ok) {
      assert.equal(limited.error.code, "rate-limited");
      assert.equal(limited.error.resetAt, "2030-01-01T00:00:00.000Z");
    }
    assert.equal(requests.length, 2, "no silent retry");

    const cleared = await service.clearToken({ workspacePath: fixture.repo });
    assert.equal(cleared.ok, true);
    assert.equal(store.data["github:token:github.com"], undefined);
  });
});

test("falls back to a saved token when gh is not signed in", async () => {
  await withFixture(async (fixture) => {
    const store = memoryStore({ "github:token:github.com": "ghp_abcdefghijklmnopqrstuvwxyz" });
    let fetched = 0;
    const fakeFetch: typeof fetch = async () => {
      fetched += 1;
      return new Response("[]", { status: 200 });
    };
    const pr = await serviceFor(fixture, "auth", { store, fetch: fakeFetch }).getPullRequest({
      workspacePath: fixture.repo,
    });
    assert.deepEqual(pr, { ok: true, value: null });
    assert.equal(fetched, 1);
  });
});

const HEAD_A = "a".repeat(40);
const HEAD_B = "b".repeat(40);

test("submits a review for the displayed head commit through gh", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture, "ok", { env: { FAKE_GH_HEAD: HEAD_A } });
    const pr = await service.getPullRequest({ workspacePath: fixture.repo });
    assert.equal(pr.ok && pr.value?.headSha, HEAD_A);
    const result = await service.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "REQUEST_CHANGES",
      body: "Please add a test for a=b",
      headSha: HEAD_A,
    });
    assert.deepEqual(result, {
      ok: true,
      value: { id: 99, state: "APPROVED", url: "https://github.com/acme/widgets/pull/7#pullrequestreview-99" },
    });
    const post = (await readFile(fixture.log, "utf8")).split("\n").find((line) => line.startsWith("api --method=POST"));
    assert.equal(
      post,
      `api --method=POST --hostname=github.com repos/acme/widgets/pulls/7/reviews --input -`,
    );
    const payload = (await readFile(fixture.log, "utf8")).split("\n").find((line) => line.startsWith("{"));
    assert.deepEqual(JSON.parse(payload!), { event: "REQUEST_CHANGES", commit_id: HEAD_A, body: "Please add a test for a=b", comments: [] });
  });
});

test("refuses a review when the head moved, the PR closed or the body is missing", async () => {
  await withFixture(async (fixture) => {
    const moved = serviceFor(fixture, "ok", { env: { FAKE_GH_HEAD: HEAD_B } });
    const result = await moved.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "APPROVE",
      body: "",
      headSha: HEAD_A,
    });
    assert.equal(result.ok, false);
    assert.equal(!result.ok && result.error.code, "head-moved");

    const closed = serviceFor(fixture, "ok", { env: { FAKE_GH_HEAD: HEAD_A, FAKE_GH_PR_STATE: "CLOSED" } });
    const closedResult = await closed.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "APPROVE",
      body: "",
      headSha: HEAD_A,
    });
    assert.equal(!closedResult.ok && closedResult.error.message, "The pull request is no longer open.");

    const service = serviceFor(fixture, "ok", { env: { FAKE_GH_HEAD: HEAD_A } });
    const empty = await service.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "COMMENT",
      body: "  ",
      headSha: HEAD_A,
    });
    assert.equal(!empty.ok && empty.error.message, "Write a review comment first.");
    const badSha = await service.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "APPROVE",
      body: "",
      headSha: "HEAD",
    });
    assert.equal(!badSha.ok && badSha.error.message, "The reviewed head commit is not valid.");
    const posts = (await readFile(fixture.log, "utf8")).split("\n").filter((line) => line.startsWith("api --method=POST"));
    assert.deepEqual(posts, []);
  });
});

test("submits a review with a saved token and the head commit as commit_id", async () => {
  await withFixture(async (fixture) => {
    const requests: Array<{ url: string; method: string; body: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      requests.push({ url, method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
      if (init?.method === "POST") {
        return new Response(JSON.stringify({ id: 5, state: "COMMENTED", html_url: "https://github.com/r/5" }), { status: 200 });
      }
      return new Response(JSON.stringify({ number: 7, state: "open", head: { ref: "feature", sha: HEAD_A }, base: { ref: "main" } }), {
        status: 200,
      });
    };
    const service = serviceFor(fixture, "ok", {
      path: `${fixture.emptyDir}:/usr/bin:/bin`,
      store: memoryStore({ "github:token:github.com": "ghp_test" }),
      fetch: fakeFetch,
    });
    const result = await service.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "COMMENT",
      body: "Looks fine",
      headSha: HEAD_A,
    });
    assert.deepEqual(result, { ok: true, value: { id: 5, state: "COMMENTED", url: "https://github.com/r/5" } });
    assert.equal(requests.length, 2);
    assert.equal(requests[1]?.url, "https://api.github.com/repos/acme/widgets/pulls/7/reviews");
    assert.deepEqual(JSON.parse(requests[1]?.body ?? "{}"), { event: "COMMENT", commit_id: HEAD_A, body: "Looks fine", comments: [] });
  });
});

test("edits a pull request title and description through gh, and refuses an empty title (row 3043)", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture, "ok");
    const edited = await service.updatePullRequest({ workspacePath: fixture.repo, number: 7, title: "New title", body: "New body" });
    assert.deepEqual(edited, { ok: true, value: { number: 7, title: "New title", body: "New body" } });
    const edits = (await readFile(fixture.log, "utf8")).split("\n").filter((line) => line.startsWith("pr edit"));
    assert.deepEqual(edits, ["pr edit 7 --repo=github.com/acme/widgets --title=New title --body=New body"]);
    const empty = await service.updatePullRequest({ workspacePath: fixture.repo, number: 7, title: "  ", body: "" });
    assert.equal(!empty.ok && empty.error.message, "A pull request needs a title.");
  });
});

test("edits a pull request with a saved token through REST PATCH (row 3043)", async () => {
  await withFixture(async (fixture) => {
    const requests: Array<{ url: string; method: string; body: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
      return new Response(JSON.stringify({ number: 7, title: "T2", body: "B2" }), { status: 200 });
    };
    const service = serviceFor(fixture, "ok", {
      path: `${fixture.emptyDir}:/usr/bin:/bin`,
      store: memoryStore({ "github:token:github.com": "ghp_test" }),
      fetch: fakeFetch,
    });
    const edited = await service.updatePullRequest({ workspacePath: fixture.repo, number: 7, title: "T2", body: "B2" });
    assert.deepEqual(edited, { ok: true, value: { number: 7, title: "T2", body: "B2" } });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, "https://api.github.com/repos/acme/widgets/pulls/7");
    assert.equal(requests[0]?.method, "PATCH");
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), { title: "T2", body: "B2" });
  });
});

test("requests reviewers through gh and refuses invalid entries (row 3045)", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture, "ok");
    const requested = await service.requestPullRequestReviewers({ workspacePath: fixture.repo, number: 7, reviewers: ["octo", "acme/reviewers", "octo"] });
    assert.deepEqual(requested, { ok: true, value: { number: 7, reviewers: ["octo", "acme/reviewers"] } });
    const edits = (await readFile(fixture.log, "utf8")).split("\n").filter((line) => line.startsWith("pr edit"));
    assert.deepEqual(edits, ["pr edit 7 --repo=github.com/acme/widgets --add-reviewer=octo --add-reviewer=acme/reviewers"]);
    const invalid = await service.requestPullRequestReviewers({ workspacePath: fixture.repo, number: 7, reviewers: ["-bad name-"] });
    assert.equal(invalid.ok, false);
    const none = await service.requestPullRequestReviewers({ workspacePath: fixture.repo, number: 7, reviewers: [] });
    assert.equal(!none.ok && none.error.message, "Choose at least one reviewer.");
  });
});

test("requests reviewers with a saved token, splitting users and teams (row 3045)", async () => {
  await withFixture(async (fixture) => {
    const requests: Array<{ url: string; method: string; body: string | null }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      requests.push({ url: String(input), method: init?.method ?? "GET", body: typeof init?.body === "string" ? init.body : null });
      return new Response(JSON.stringify({ number: 7 }), { status: 201 });
    };
    const service = serviceFor(fixture, "ok", {
      path: `${fixture.emptyDir}:/usr/bin:/bin`,
      store: memoryStore({ "github:token:github.com": "ghp_test" }),
      fetch: fakeFetch,
    });
    const requested = await service.requestPullRequestReviewers({ workspacePath: fixture.repo, number: 7, reviewers: ["octo", "acme/reviewers"] });
    assert.deepEqual(requested, { ok: true, value: { number: 7, reviewers: ["octo", "acme/reviewers"] } });
    assert.equal(requests.length, 1);
    assert.equal(requests[0]?.url, "https://api.github.com/repos/acme/widgets/pulls/7/requested_reviewers");
    assert.equal(requests[0]?.method, "POST");
    assert.deepEqual(JSON.parse(requests[0]?.body ?? "{}"), { reviewers: ["octo"], team_reviewers: ["reviewers"] });
  });
});
