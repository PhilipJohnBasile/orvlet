import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitHubService, type GitHubCredentialStore } from "../src/git/githubService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const HEAD = "a".repeat(40);
const DIFF_FILES = [
  [{ filename: "src/example.ts", status: "modified", patch: "@@ -3 +3 @@\n-before()\n+after()" }],
  [{ filename: "src/next.ts", status: "added", patch: "@@ -0,0 +1 @@\n+new()" }],
];
const COMMENT: { path: string; line: number; side: "RIGHT"; body: string } = {
  path: "src/example.ts",
  line: 3,
  side: "RIGHT",
  body: "Could we keep this name consistent?",
};

const FAKE_GH = `#!/bin/sh
printf '%s\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
case "$*" in
  *"pr view"*)
    printf '{"state":"%s","headRefOid":"%s"}\n' "\${FAKE_GH_PR_STATE:-OPEN}" "\${FAKE_GH_HEAD:-}"
    exit 0 ;;
  *"--method=POST"*)
    cat > "$FAKE_GH_REVIEW_INPUT"
    echo '{"id":99,"state":"COMMENTED","html_url":"https://github.com/acme/widgets/pull/7#pullrequestreview-99"}'
    exit 0 ;;
  *"--paginate"*)
    printf '%s\n' "$FAKE_GH_DIFF_FILES"
    exit 0 ;;
esac
echo "unexpected: $*" >&2
exit 2
`;

async function withFixture(
  run: (fixture: { repo: string; bin: string; empty: string; log: string; input: string }) => Promise<void>,
) {
  const restoreEnvironment = useFixtureGitEnvironment();
  const temporary = await makeTempDir("orvlet-review-draft-comments-");
  try {
    const repo = await initRepo(join(temporary.path, "repo"));
    await commitFiles(repo, "base", { "src/example.ts": "before()\n" });
    await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
    const bin = join(temporary.path, "bin");
    const empty = join(temporary.path, "empty");
    await mkdir(bin);
    await mkdir(empty);
    const gh = join(bin, "gh");
    await writeFile(gh, FAKE_GH);
    await chmod(gh, 0o755);
    const log = join(temporary.path, "gh.log");
    const input = join(temporary.path, "review-input.json");
    await writeFile(log, "");
    await run({ repo, bin, empty, log, input });
  } finally {
    restoreEnvironment();
    await temporary.cleanup();
  }
}

function serviceFor(
  fixture: { bin: string; empty: string; log: string; input: string },
  options: { path?: string; store?: GitHubCredentialStore; fetch?: typeof fetch; head?: string; state?: string; files?: unknown } = {},
) {
  return createGitHubService({
    env: () => ({
      ...process.env,
      PATH: options.path ?? `${fixture.bin}:/usr/bin:/bin`,
      FAKE_GH_LOG: fixture.log,
      FAKE_GH_REVIEW_INPUT: fixture.input,
      FAKE_GH_HEAD: options.head ?? HEAD,
      FAKE_GH_PR_STATE: options.state ?? "OPEN",
      FAKE_GH_DIFF_FILES: JSON.stringify(options.files ?? DIFF_FILES),
    }),
    ...(options.store ? { credentialStore: options.store } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

test("draft line comments are read against the displayed head and submitted in one gh review POST", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture);
    const diff = await service.getPullRequestReviewDiff({ workspacePath: fixture.repo, number: 7, headSha: HEAD });
    assert.deepEqual(diff, {
      ok: true,
      value: {
        headSha: HEAD,
        files: [
          { path: "src/example.ts", status: "modified", patch: "@@ -3 +3 @@\n-before()\n+after()" },
          { path: "src/next.ts", status: "added", patch: "@@ -0,0 +1 @@\n+new()" },
        ],
      },
    });

    const submitted = await service.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "COMMENT",
      body: "Please review this update.",
      headSha: HEAD,
      comments: [COMMENT],
    });
    assert.deepEqual(submitted, {
      ok: true,
      value: { id: 99, state: "COMMENTED", url: "https://github.com/acme/widgets/pull/7#pullrequestreview-99" },
    });
    const calls = (await readFile(fixture.log, "utf8")).split("\n").filter(Boolean);
    const posts = calls.filter((call) => call.includes("--method=POST"));
    assert.equal(posts.length, 1, "all inline comments are part of one review request");
    assert.match(posts[0]!, /--input -/u);
    assert.doesNotMatch(posts[0]!, /Could we keep this name/u, "private review text is not in CLI arguments");
    assert.deepEqual(JSON.parse(await readFile(fixture.input, "utf8")), {
      event: "COMMENT",
      commit_id: HEAD,
      body: "Please review this update.",
      comments: [COMMENT],
    });
  });
});

test("stale heads and malformed inline comments are refused before the review POST", async () => {
  await withFixture(async (fixture) => {
    const moved = serviceFor(fixture, { head: "b".repeat(40) });
    const stale = await moved.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "COMMENT",
      body: "Please review this update.",
      headSha: HEAD,
      comments: [COMMENT],
    });
    assert.equal(!stale.ok && stale.error.code, "head-moved");

    const service = serviceFor(fixture);
    const invalid = await service.submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "COMMENT",
      body: "Please review this update.",
      headSha: HEAD,
      comments: [{ path: "src/example.ts", line: 0, side: "MIDDLE", body: "Comment" }] as never,
    });
    assert.equal(invalid.ok, false);
    assert.deepEqual(
      (await readFile(fixture.log, "utf8")).split("\n").filter((call) => call.includes("--method=POST")),
      [],
    );
  });
});

test("saved-token review transport posts the body and inline comments in one REST request", async () => {
  await withFixture(async (fixture) => {
    const requests: Array<{ url: string; method: string; body: string | null; authorization: string | undefined }> = [];
    const store: GitHubCredentialStore = {
      async load(key) {
        return key === "github:token:github.com" ? "saved-test-token" : null;
      },
      async save() {},
      async delete() {},
    };
    const fakeFetch: typeof fetch = async (input, init) => {
      requests.push({
        url: String(input),
        method: init?.method ?? "GET",
        body: typeof init?.body === "string" ? init.body : null,
        authorization: new Headers(init?.headers).get("Authorization") ?? undefined,
      });
      return init?.method === "POST"
        ? new Response(JSON.stringify({ id: 10, state: "COMMENTED", html_url: "https://github.com/acme/widgets/pull/7#review-10" }))
        : String(input).includes("/files?")
          ? new Response(JSON.stringify(DIFF_FILES.flat()))
          : new Response(JSON.stringify({ state: "open", head: { sha: HEAD } }));
    };
    const result = await serviceFor(fixture, { path: `${fixture.empty}:/usr/bin:/bin`, store, fetch: fakeFetch }).submitReview({
      workspacePath: fixture.repo,
      number: 7,
      event: "COMMENT",
      body: "Please review this change.",
      headSha: HEAD,
      comments: [COMMENT],
    });
    assert.equal(result.ok, true);
    assert.equal(requests.length, 4);
    assert.equal(requests[3]?.url, "https://api.github.com/repos/acme/widgets/pulls/7/reviews");
    assert.equal(requests[3]?.authorization, "Bearer saved-test-token");
    assert.deepEqual(JSON.parse(requests[3]?.body ?? "{}"), {
      event: "COMMENT",
      commit_id: HEAD,
      body: "Please review this change.",
      comments: [COMMENT],
    });
  });
});


test("Host refuses unsafe, unknown and wrong-side targets without posting", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture);
    const targets = [
      { ...COMMENT, path: "../src/example.ts" },
      { ...COMMENT, path: "src//example.ts" },
      { ...COMMENT, path: "src/missing.ts" },
      { ...COMMENT, line: 200 },
      { ...COMMENT, line: 4, side: "LEFT" as const },
      { ...COMMENT, body: " " },
      { ...COMMENT, unexpected: true },
    ];
    for (const comment of targets) {
      const result = await service.submitReview({ workspacePath: fixture.repo, number: 7,
        event: "COMMENT", body: "Review", headSha: HEAD, comments: [comment] });
      assert.equal(result.ok, false, JSON.stringify(comment));
    }
    const noPatch = serviceFor(fixture, { files: [[{ filename: COMMENT.path, status: "modified" }]] });
    assert.equal((await noPatch.submitReview({ workspacePath: fixture.repo, number: 7,
      event: "COMMENT", body: "Review", headSha: HEAD, comments: [COMMENT] })).ok, false);
    assert.equal((await readFile(fixture.log, "utf8")).includes("--method=POST"), false);
  });
});

test("whole diff refuses a file ceiling and duplicate paths rather than authorizing a subset", async () => {
  await withFixture(async (fixture) => {
    const store: GitHubCredentialStore = { async load() { return "saved-test-token"; }, async save() {}, async delete() {} };
    let pages = 0;
    const fakeFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (!url.pathname.endsWith("/files")) return new Response(JSON.stringify({ state: "open", head: { sha: HEAD } }));
      const page = Number(url.searchParams.get("page")); pages += 1;
      return new Response(JSON.stringify(Array.from({ length: 100 }, (_, index) => ({
        filename: `src/${(page - 1) * 100 + index}.ts`, status: "modified", patch: null,
      }))));
    };
    const ceiling = await serviceFor(fixture, { path: `${fixture.empty}:/usr/bin:/bin`, store, fetch: fakeFetch })
      .getPullRequestReviewDiff({ workspacePath: fixture.repo, number: 7, headSha: HEAD });
    assert.equal(!ceiling.ok && ceiling.error.message, "The review diff exceeded its read limit.");
    assert.equal(pages, 30);
    const duplicate = await serviceFor(fixture, { files: [[...DIFF_FILES[0]!, ...DIFF_FILES[0]!]] })
      .getPullRequestReviewDiff({ workspacePath: fixture.repo, number: 7, headSha: HEAD });
    assert.equal(!duplicate.ok && duplicate.error.message, "The review diff contains duplicate file paths.");
  });
});

test("left deleted lines and right context lines are valid but hunk overflow is refused", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture, { files: [[{ filename: COMMENT.path, status: "modified",
      patch: "@@ -3,2 +3,2 @@\n-before()\n+after()\n context()" }]] });
    const result = await service.submitReview({ workspacePath: fixture.repo, number: 7,
      event: "APPROVE", body: "", headSha: HEAD,
      comments: [{ ...COMMENT, side: "LEFT" }, { ...COMMENT, line: 4 }] });
    assert.equal(result.ok, true);
    const overflow = serviceFor(fixture, { files: [[{ filename: COMMENT.path, status: "modified",
      patch: "@@ -3,2 +3,2 @@\n-before()\n+after()\n context()\n+outside()" }]] });
    const refused = await overflow.submitReview({ workspacePath: fixture.repo, number: 7,
      event: "APPROVE", body: "", headSha: HEAD, comments: [COMMENT] });
    assert.equal(refused.ok, false);
    assert.equal((await readFile(fixture.log, "utf8")).split("\n").filter((call) => call.includes("--method=POST")).length, 1);
  });
});


test("head movement during the diff read refuses the entire write", async () => {
  await withFixture(async (fixture) => {
    let headReads = 0;
    let posts = 0;
    const store: GitHubCredentialStore = { async load() { return "saved-test-token"; }, async save() {}, async delete() {} };
    const fakeFetch: typeof fetch = async (input, init) => {
      if (init?.method === "POST") { posts += 1; return new Response("{}", { status: 500 }); }
      if (String(input).includes("/files?")) return new Response(JSON.stringify(DIFF_FILES.flat()));
      headReads += 1;
      return new Response(JSON.stringify({ state: "open", head: { sha: headReads === 1 ? HEAD : "b".repeat(40) } }));
    };
    const result = await serviceFor(fixture, { path: `${fixture.empty}:/usr/bin:/bin`, store, fetch: fakeFetch })
      .submitReview({ workspacePath: fixture.repo, number: 7, event: "COMMENT", body: "Review", headSha: HEAD, comments: [COMMENT] });
    assert.equal(!result.ok && result.error.code, "head-moved");
    assert.equal(posts, 0);
  });
});

test("a gh write authentication failure never retries the review with the saved token", async () => {
  await withFixture(async (fixture) => {
    await writeFile(join(fixture.bin, "gh"), FAKE_GH.replace(
      '    cat > "$FAKE_GH_REVIEW_INPUT"',
      '    cat > "$FAKE_GH_REVIEW_INPUT"\n    echo "authentication failed: HTTP 401" >&2; exit 1',
    ));
    let restCalls = 0;
    const store: GitHubCredentialStore = { async load() { return "saved-test-token"; }, async save() {}, async delete() {} };
    const fakeFetch: typeof fetch = async () => { restCalls += 1; return new Response("{}"); };
    const service = serviceFor(fixture, { store, fetch: fakeFetch });
    service.authentication!.bindPolicy(async () => ({ status: { method: "cli", account: null }, token: null }));
    const result = await service.submitReview({
      workspacePath: fixture.repo, number: 7, event: "COMMENT", body: "Review", headSha: HEAD, comments: [COMMENT],
    });
    assert.equal(result.ok, false);
    assert.equal(restCalls, 0);
    assert.equal((await readFile(fixture.log, "utf8")).split("\n").filter((call) => call.includes("--method=POST")).length, 1);
  });
});

test("oversized patch data and excessive comment arrays fail before any POST", async () => {
  await withFixture(async (fixture) => {
    const store: GitHubCredentialStore = { async load() { return "saved-test-token"; }, async save() {}, async delete() {} };
    const fakeFetch: typeof fetch = async (input) => new Response(JSON.stringify(String(input).includes("/files?")
      ? [{ filename: COMMENT.path, status: "modified", patch: "x".repeat(16 * 1024 * 1024) }]
      : { state: "open", head: { sha: HEAD } }));
    const oversized = serviceFor(fixture, { path: `${fixture.empty}:/usr/bin:/bin`, store, fetch: fakeFetch });
    const oversizedResult = await oversized.getPullRequestReviewDiff({ workspacePath: fixture.repo, number: 7, headSha: HEAD });
    assert.equal(!oversizedResult.ok && oversizedResult.error.message, "The review diff exceeded its read limit.");
    const service = serviceFor(fixture);
    for (const comments of [Array.from({ length: 101 }, () => COMMENT), [{ ...COMMENT, body: "x".repeat(65537) }], null]) {
      const result = await service.submitReview({ workspacePath: fixture.repo, number: 7,
        event: "COMMENT", body: "Review", headSha: HEAD, comments: comments as never });
      assert.equal(result.ok, false);
    }
    assert.equal((await readFile(fixture.log, "utf8")).includes("--method=POST"), false);
  });
});


test("an early target cannot authorize a truncated or malformed complete patch", async () => {
  await withFixture(async (fixture) => {
    for (const patch of [
      "@@ -3,2 +3,2 @@\n-before()\n+after()",
      "@@ -3 +3 @@\n-before()\n+after()\n@@ -8,2 +8,2 @@\n-later()\n+changed()",
      "@@ -3 +3 @@\n-before()\n+after()\n@@ malformed",
    ]) {
      const result = await serviceFor(fixture, { files: [[{ filename: COMMENT.path, status: "modified", patch }]] })
        .submitReview({ workspacePath: fixture.repo, number: 7, event: "COMMENT", body: "Review", headSha: HEAD, comments: [COMMENT] });
      assert.equal(result.ok, false, patch);
    }
    assert.equal((await readFile(fixture.log, "utf8")).includes("--method=POST"), false);
  });
});

test("successful token read fallback supplies the sole authenticated write when installed gh is not signed in", async () => {
  await withFixture(async (fixture) => {
    await writeFile(join(fixture.bin, "gh"), FAKE_GH.replace('case "$*" in',
      'echo "authentication failed: HTTP 401" >&2; exit 1\ncase "$*" in'));
    const requests: Array<{ url: string; method: string; body: unknown }> = [];
    const store: GitHubCredentialStore = { async load() { return "saved-test-token"; }, async save() {}, async delete() {} };
    const fakeFetch: typeof fetch = async (input, init) => {
      const method = init?.method ?? "GET";
      requests.push({ url: String(input), method, body: typeof init?.body === "string" ? JSON.parse(init.body) : null });
      if (method === "POST") return new Response(JSON.stringify({ id: 19, state: "COMMENTED" }));
      return new Response(JSON.stringify(String(input).includes("/files?") ? DIFF_FILES.flat() : { state: "open", head: { sha: HEAD } }));
    };
    const result = await serviceFor(fixture, { store, fetch: fakeFetch }).submitReview({
      workspacePath: fixture.repo, number: 7, event: "COMMENT", body: "Review", headSha: HEAD, comments: [COMMENT],
    });
    assert.equal(result.ok, true);
    const posts = requests.filter((request) => request.method === "POST");
    assert.equal(posts.length, 1);
    assert.deepEqual(posts[0]?.body, { event: "COMMENT", commit_id: HEAD, body: "Review", comments: [COMMENT] });
    assert.equal((await readFile(fixture.log, "utf8")).includes("--method=POST"), false);
  });
});
