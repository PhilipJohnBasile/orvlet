// Row 2171, as amended by row 3043 (specs/github.md, "Edit title and description" and
// "Title and body are written only at creation and by the explicit edit above"): a
// forge-edited pull request title (or body) is never overwritten. Orvlet writes title/body
// only at creation and from the user-confirmed Edit dialog (`updatePullRequest`); every
// other operation (ready, reopen, merge, checks, branch delete, reviewer requests, branch
// stack base moves, Push updates' plain git push) must leave them alone. Proven
// behaviourally through the fake-gh call log and the REST arm's captured PATCH bodies,
// plus a structural guard over the service source. Fixture shape follows
// packages/services/test/github.test.ts.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { createGitHubService, type GitHubCredentialStore } from "../src/git/githubService.js";

const execFileAsync = promisify(execFile);

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
case "$1 $2" in
  "pr view")
    echo '{"number":7,"title":"Add widgets","state":"OPEN","isDraft":true,"url":"https://github.com/acme/widgets/pull/7","baseRefName":"main","headRefName":"feature","headRefOid":"aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa","author":{"login":"octo"},"reviewDecision":"","mergeable":"MERGEABLE","updatedAt":"2026-01-01T00:00:00Z"}'
    exit 0 ;;
  "pr create") echo "https://github.com/acme/widgets/pull/7"; exit 0 ;;
  "pr edit") exit 0 ;;
  "pr ready") exit 0 ;;
  "pr reopen") exit 0 ;;
  "pr merge") exit 0 ;;
  "pr checks") echo '[]'; exit 0 ;;
esac
if [ "$1" = "api" ]; then echo '{}'; exit 0; fi
echo "unexpected: $*" >&2; exit 2
`;

async function git(cwd: string, ...args: string[]): Promise<void> {
  await execFileAsync("git", args, { cwd });
}

interface Fixture {
  repo: string;
  binDir: string;
  emptyDir: string;
  log: string;
}

async function withFixture(run: (fixture: Fixture) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-pr-title-test-")));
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
  extra?: { path?: string; store?: GitHubCredentialStore; fetch?: typeof fetch },
) {
  return createGitHubService({
    env: () => ({
      ...process.env,
      PATH: extra?.path ?? `${fixture.binDir}:/usr/bin:/bin`,
      FAKE_GH_LOG: fixture.log,
    }),
    ...(extra?.store ? { credentialStore: extra.store } : {}),
    ...(extra?.fetch ? { fetch: extra.fetch } : {}),
  });
}

function memoryStore(initial: Record<string, string> = {}): GitHubCredentialStore {
  const data = { ...initial };
  return {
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

test("gh arm: title and body are sent only by pr create, never by ready/reopen/merge/delete", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture);
    const created = await service.createPullRequest({
      workspacePath: fixture.repo,
      title: "Add widgets",
      body: "Plan body",
      base: "main",
      draft: true,
    });
    assert.equal(created.ok, true);

    assert.equal((await service.markPullRequestReady({ workspacePath: fixture.repo, number: 7 })).ok, true);
    assert.equal((await service.reopenPullRequest({ workspacePath: fixture.repo, number: 7 })).ok, true);
    assert.equal(
      (await service.mergePullRequest({
        workspacePath: fixture.repo,
        number: 7,
        method: "squash",
        headSha: "a".repeat(40),
      })).ok,
      true,
    );
    assert.equal((await service.deleteRemoteBranch({ workspacePath: fixture.repo, branch: "feature" })).ok, true);

    const lines = (await readFile(fixture.log, "utf8")).split("\n").filter(Boolean);
    const titleLines = lines.filter((line) => line.includes("--title"));
    const bodyLines = lines.filter((line) => line.includes("--body"));
    assert.equal(titleLines.length, 1, `title written outside create: ${titleLines.join(" | ")}`);
    assert.equal(bodyLines.length, 1, `body written outside create: ${bodyLines.join(" | ")}`);
    assert.match(titleLines[0] ?? "", /^pr create /);
    assert.equal(lines.some((line) => line.startsWith("pr edit")), false);
  });
});

test("REST arm: the only pulls PATCH (reopen) sends state and nothing else", async () => {
  await withFixture(async (fixture) => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      requests.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response("{}", { status: 200 });
    };
    const service = serviceFor(fixture, {
      path: fixture.emptyDir,
      store: memoryStore({ "github:token:github.com": "test-token" }),
      fetch: fakeFetch,
    });
    const reopened = await service.reopenPullRequest({ workspacePath: fixture.repo, number: 7 });
    assert.equal(reopened.ok, true);
    const patches = requests.filter((request) => request.method === "PATCH");
    assert.equal(patches.length, 1);
    assert.match(patches[0]?.url ?? "", /\/pulls\/7$/);
    assert.deepEqual(Object.keys(patches[0]?.body as Record<string, unknown>), ["state"]);
  });
});

test("gh arm: the confirmed edit writes title/body once; requesting reviewers writes neither (row 3043)", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture);
    const updated = await service.updatePullRequest({
      workspacePath: fixture.repo,
      number: 7,
      title: "Add widgets, take two",
      body: "Revised body",
    });
    assert.equal(updated.ok, true);
    assert.equal(
      (await service.requestPullRequestReviewers({ workspacePath: fixture.repo, number: 7, reviewers: ["octo"] })).ok,
      true,
    );
    const lines = (await readFile(fixture.log, "utf8")).split("\n").filter(Boolean);
    const edits = lines.filter((line) => line.startsWith("pr edit"));
    assert.equal(edits.length, 2, edits.join(" | "));
    const [update, reviewers] = edits;
    assert.match(update ?? "", /--title=Add widgets, take two/);
    assert.match(update ?? "", /--body=Revised body/);
    assert.match(reviewers ?? "", /--add-reviewer=octo/);
    assert.doesNotMatch(reviewers ?? "", /--title|--body/);
  });
});

test("REST arm: the confirmed edit PATCH sends exactly title and body (row 3043)", async () => {
  await withFixture(async (fixture) => {
    const requests: Array<{ method: string; url: string; body: unknown }> = [];
    const fakeFetch: typeof fetch = async (input, init) => {
      requests.push({
        method: init?.method ?? "GET",
        url: String(input),
        body: init?.body ? JSON.parse(String(init.body)) : null,
      });
      return new Response("{}", { status: 200 });
    };
    const service = serviceFor(fixture, {
      path: fixture.emptyDir,
      store: memoryStore({ "github:token:github.com": "test-token" }),
      fetch: fakeFetch,
    });
    const updated = await service.updatePullRequest({
      workspacePath: fixture.repo,
      number: 7,
      title: "Add widgets, take two",
      body: "Revised body",
    });
    assert.equal(updated.ok, true);
    const patches = requests.filter((request) => request.method === "PATCH");
    assert.equal(patches.length, 1);
    assert.match(patches[0]?.url ?? "", /\/pulls\/7$/);
    assert.deepEqual(patches[0]?.body, { title: "Add widgets, take two", body: "Revised body" });
  });
});

test("structural guard: title/body are written only by pr create and the one confirmed-edit pr edit / PATCH (rows 2171, 3043)", async () => {
  const source = await readFile(new URL("../src/git/githubService.ts", import.meta.url), "utf8");
  // Every `gh pr edit` argument list: exactly one carries --title/--body (updatePullRequest,
  // the user-confirmed edit of specs/github.md row 3043); the others (reviewer requests,
  // branch-stack base moves) must carry neither.
  const prEdits = [...source.matchAll(/\[\s*"pr",\s*"edit"[\s\S]*?\]/g)].map((match) => match[0]);
  assert.ok(prEdits.length >= 2, "expected the confirmed edit and at least one other pr edit");
  const titleEdits = prEdits.filter((call) => call.includes("--title") || call.includes("--body"));
  assert.equal(titleEdits.length, 1, `pr edit calls carrying title/body: ${titleEdits.join(" | ")}`);
  assert.match(titleEdits[0] ?? "", /--title=/);
  assert.match(titleEdits[0] ?? "", /--body=/);
  // Every REST PATCH body: exactly one is { title, body } (updatePullRequest); the others
  // (reopen {state}, stack base {base}) must carry neither key.
  const patchBodies = [...source.matchAll(/method:\s*"PATCH",\s*body:\s*\{([^}]*)\}/g)].map(
    (match) => match[1] ?? "",
  );
  assert.ok(patchBodies.length >= 2, "expected the edit, reopen and base-move PATCH bodies");
  const titlePatches = patchBodies.filter((body) => /\btitle\b|\bbody\b/.test(body));
  assert.equal(titlePatches.length, 1, `PATCH bodies carrying title/body: ${titlePatches.join(" | ")}`);
  assert.deepEqual(
    (titlePatches[0] ?? "").split(",").map((part) => part.trim()),
    ["title", "body"],
  );
});
