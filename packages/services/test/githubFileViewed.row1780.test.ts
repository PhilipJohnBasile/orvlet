// Run with: pnpm exec tsx --test packages/services/test/githubFileViewed.row1780.test.ts
// Mark pull-request files as viewed (specs/github-review-inbox.md, "Viewed-file markers"; ledger row 1780): the Host
// reads the pull request's GraphQL id and sends one markFileAsViewed or unmarkFileAsViewed mutation for the file
// through the user's own gh or saved token. A fake gh and a fake fetch; no GitHub is contacted.
import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitHubService, type GitHubCredentialStore } from "../src/git/githubService.js";
import { commitFiles, git, initRepo, makeTempDir, useFixtureGitEnvironment } from "./fixtures/gitRepoFixture.js";

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  case "$*" in
    *OrvletPullRequestId*) cat "$FAKE_GH_DIR/id.json"; exit 0 ;;
    *OrvletMarkFileViewed*|*OrvletUnmarkFileViewed*) cat "$FAKE_GH_DIR/mutation.json"; exit 0 ;;
  esac
fi
echo "unexpected: $*" >&2
exit 2
`;

async function withFixture(run: (fixture: { repo: string; ghDir: string; log: string; bin: string }) => Promise<void>) {
  const restoreEnvironment = useFixtureGitEnvironment();
  const temporary = await makeTempDir("orvlet-file-viewed-");
  try {
    const repo = await initRepo(join(temporary.path, "repo"));
    await commitFiles(repo, "base", { "base.txt": "base\n" });
    await git(repo, "remote", "add", "origin", "git@github.com:acme/widgets.git");
    const bin = join(temporary.path, "bin");
    const ghDir = join(temporary.path, "gh-data");
    await mkdir(bin);
    await mkdir(ghDir);
    await writeFile(join(bin, "gh"), FAKE_GH);
    await chmod(join(bin, "gh"), 0o755);
    await writeFile(join(ghDir, "id.json"), JSON.stringify({ data: { repository: { pullRequest: { id: "PR_kwDOabc123" } } } }));
    await writeFile(join(ghDir, "mutation.json"), JSON.stringify({ data: { markFileAsViewed: { pullRequest: { id: "PR_kwDOabc123" } } } }));
    const log = join(temporary.path, "gh.log");
    await writeFile(log, "");
    await run({ repo, ghDir, log, bin });
  } finally {
    restoreEnvironment();
    await temporary.cleanup();
  }
}

const serviceFor = (fixture: { ghDir: string; log: string; bin: string }, options: { path?: string; store?: GitHubCredentialStore; fetch?: typeof fetch } = {}) =>
  createGitHubService({
    env: () => ({ ...process.env, PATH: options.path ?? `${fixture.bin}:${process.env.PATH ?? "/usr/bin:/bin"}`, FAKE_GH_DIR: fixture.ghDir, FAKE_GH_LOG: fixture.log }),
    ...(options.store ? { credentialStore: options.store } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });

test("marking a file sends the pull request id and the path as raw strings, once; unmarking uses the other mutation", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture);
    const marked = await service.setPullRequestFileViewed({ workspacePath: fixture.repo, number: 31, path: "src/base.ts", viewed: true });
    assert.deepEqual(marked, { ok: true, value: { path: "src/base.ts", viewedState: "VIEWED" } });
    // A query spans several log lines, so calls are cut at each "api graphql".
    const graphqlCalls = async () => (await readFile(fixture.log, "utf8")).split(/^(?=api graphql)/mu).filter((entry) => entry.startsWith("api graphql"));
    let calls = await graphqlCalls();
    assert.equal(calls.length, 2, "one id read and one mutation");
    assert.match(calls[0]!, /OrvletPullRequestId[\s\S]*-F number=31/u);
    assert.match(calls[1]!, /OrvletMarkFileViewed/u);
    assert.match(calls[1]!, /-f pullRequestId=PR_kwDOabc123/u);
    assert.match(calls[1]!, /-f path=src\/base\.ts/u);
    assert.doesNotMatch(calls[1]!, /unmarkFileAsViewed/u);

    const unmarked = await service.setPullRequestFileViewed({ workspacePath: fixture.repo, number: 31, path: "src/base.ts", viewed: false });
    assert.deepEqual(unmarked, { ok: true, value: { path: "src/base.ts", viewedState: "UNVIEWED" } });
    calls = await graphqlCalls();
    assert.equal(calls.length, 4);
    assert.match(calls.at(-1)!, /OrvletUnmarkFileViewed/u);
  });
});

test("a path that starts with @ is sent as text, never read as a file", async () => {
  await withFixture(async (fixture) => {
    const result = await serviceFor(fixture).setPullRequestFileViewed({ workspacePath: fixture.repo, number: 31, path: "@scope/pkg/index.ts", viewed: true });
    assert.equal(result.ok, true);
    const calls = await readFile(fixture.log, "utf8");
    assert.match(calls, /-f path=@scope\/pkg\/index\.ts/u, "raw string flag");
    assert.doesNotMatch(calls, /-F path=/u, "the typed-field flag would read a file named by the @ path");
  });
});

test("invalid requests are refused before any request, and a missing pull request is reported", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture);
    for (const request of [
      { number: 0, path: "a.ts", viewed: true },
      { number: 31, path: "", viewed: true },
      { number: 31, path: "a\nb.ts", viewed: true },
      { number: 31, path: "x".repeat(5000), viewed: true },
    ]) {
      const result = await service.setPullRequestFileViewed({ workspacePath: fixture.repo, ...request });
      assert.equal(result.ok, false, JSON.stringify(request).slice(0, 60));
    }
    assert.doesNotMatch(await readFile(fixture.log, "utf8"), /api graphql/u, "nothing was sent");
    await writeFile(join(fixture.ghDir, "id.json"), JSON.stringify({ data: { repository: { pullRequest: null } } }));
    const missing = await service.setPullRequestFileViewed({ workspacePath: fixture.repo, number: 99, path: "a.ts", viewed: true });
    assert.ok(!missing.ok && missing.error.code === "not-found");
    assert.doesNotMatch(await readFile(fixture.log, "utf8"), /OrvletMarkFileViewed/u, "no mutation without a pull request id");
  });
});

test("with a saved token the mutation goes to the host GraphQL endpoint with the same variables", async () => {
  await withFixture(async (fixture) => {
    const emptyBin = join(fixture.ghDir, "empty-bin");
    await mkdir(emptyBin);
    const store: GitHubCredentialStore = { async load(key) { return key === "github:token:github.com" ? "test-token" : null; }, async save() {}, async delete() {} };
    const bodies: Array<{ query: string; variables: Record<string, unknown> }> = [];
    const fetch: typeof globalThis.fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body)) as { query: string; variables: Record<string, unknown> };
      bodies.push(body);
      const data = body.query.includes("OrvletPullRequestId") ? { data: { repository: { pullRequest: { id: "PR_x" } } } } : { data: { markFileAsViewed: { pullRequest: { id: "PR_x" } } } };
      return new Response(JSON.stringify(data), { status: 200, headers: { "content-type": "application/json" } });
    };
    const result = await serviceFor(fixture, { path: `${emptyBin}:/usr/bin:/bin`, store, fetch }).setPullRequestFileViewed({ workspacePath: fixture.repo, number: 31, path: "src/a.ts", viewed: true });
    assert.equal(result.ok, true, JSON.stringify(result));
    assert.equal(bodies.length, 2);
    assert.deepEqual(bodies[1]?.variables, { pullRequestId: "PR_x", path: "src/a.ts" });
    assert.match(bodies[1]!.query, /markFileAsViewed/u);
  });
});
