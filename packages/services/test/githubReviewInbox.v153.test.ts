import assert from "node:assert/strict";
import { chmod, mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { createGitHubService, type GitHubCredentialStore } from "../src/git/githubService.js";
import {
  commitFiles,
  git,
  initRepo,
  makeTempDir,
  useFixtureGitEnvironment,
} from "./fixtures/gitRepoFixture.js";

const INBOX = {
  data: {
    search: {
      nodes: [
        {
          number: 31,
          title: "Base change",
          state: "OPEN",
          isDraft: false,
          url: "https://github.com/acme/widgets/pull/31",
          baseRefName: "main",
          headRefName: "feature-base",
          headRefOid: "a".repeat(40),
          author: { login: "octo" },
          reviewDecision: "REVIEW_REQUIRED",
          mergeable: "MERGEABLE",
          updatedAt: "2026-09-29T10:00:00Z",
          headRepository: { nameWithOwner: "acme/widgets" },
        },
      ],
    },
  },
};

const FILES_FIRST_PAGE = {
  data: {
    repository: {
      pullRequest: {
        files: {
          nodes: [{ path: "src/base.ts", viewerViewedState: "VIEWED" }],
          pageInfo: { hasNextPage: true, endCursor: "cursor-1" },
        },
      },
    },
  },
};

const FILES_SECOND_PAGE = {
  data: {
    repository: {
      pullRequest: {
        files: {
          nodes: [
            { path: "src/next.ts", viewerViewedState: "UNVIEWED" },
            { path: "src/changed.ts", viewerViewedState: "DISMISSED" },
          ],
          pageInfo: { hasNextPage: false, endCursor: "cursor-2" },
        },
      },
    },
  },
};

const FAKE_GH = `#!/bin/sh
printf '%s\\n' "$*" >> "$FAKE_GH_LOG"
if [ "$1" = "--version" ]; then echo "gh version 2.99.0 (fake)"; exit 0; fi
if [ "$1" = "api" ] && [ "$2" = "graphql" ]; then
  case "$*" in
    *OrvletReviewInbox*) cat "$FAKE_GH_DIR/inbox.json"; exit 0 ;;
    *OrvletPullRequestReviewFiles*)
      case "$*" in *after=cursor-1*) cat "$FAKE_GH_DIR/files-second.json" ;; *) cat "$FAKE_GH_DIR/files-first.json" ;; esac
      exit 0 ;;
  esac
fi
echo "unexpected: $*" >&2
exit 2
`;

async function withFixture(
  run: (fixture: { repo: string; ghDir: string; log: string }) => Promise<void>,
) {
  const restoreEnvironment = useFixtureGitEnvironment();
  const temporary = await makeTempDir("orvlet-review-inbox-");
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
    await writeFile(join(ghDir, "inbox.json"), JSON.stringify(INBOX));
    await writeFile(join(ghDir, "files-first.json"), JSON.stringify(FILES_FIRST_PAGE));
    await writeFile(join(ghDir, "files-second.json"), JSON.stringify(FILES_SECOND_PAGE));
    const log = join(temporary.path, "gh.log");
    await writeFile(log, "");
    await run({ repo, ghDir, log });
  } finally {
    restoreEnvironment();
    await temporary.cleanup();
  }
}

function serviceFor(
  fixture: { ghDir: string; log: string },
  options: { path?: string; store?: GitHubCredentialStore; fetch?: typeof fetch } = {},
) {
  return createGitHubService({
    env: () => ({
      ...process.env,
      PATH:
        options.path ??
        `${fixture.ghDir.replace(/gh-data$/u, "bin")}:${process.env.PATH ?? "/usr/bin:/bin"}`,
      FAKE_GH_DIR: fixture.ghDir,
      FAKE_GH_LOG: fixture.log,
    }),
    ...(options.store ? { credentialStore: options.store } : {}),
    ...(options.fetch ? { fetch: options.fetch } : {}),
  });
}

test("review inbox filters use GitHub viewer qualifiers and include the base repository", async () => {
  await withFixture(async (fixture) => {
    const service = serviceFor(fixture);
    for (const filter of ["review-requested", "assigned", "authored"] as const) {
      const result = await service.listPullRequestReviewInbox({
        workspacePath: fixture.repo,
        filter,
      });
      assert.equal(result.ok, true);
      if (result.ok) {
        assert.equal(result.value[0]?.number, 31);
        assert.equal(result.value[0]?.headRepositoryNameWithOwner, "acme/widgets");
        assert.equal(result.value[0]?.baseRepositoryNameWithOwner, "acme/widgets");
      }
    }
    const calls = await readFile(fixture.log, "utf8");
    assert.match(calls, /review-requested:@me/u);
    assert.match(calls, /assignee:@me/u);
    assert.match(calls, /author:@me/u);
    assert.match(calls, /is:open/u);
  });
});

test("review-file reads paginate and preserve viewed, unviewed, and dismissed states", async () => {
  await withFixture(async (fixture) => {
    const result = await serviceFor(fixture).getPullRequestReviewFiles({
      workspacePath: fixture.repo,
      number: 31,
    });
    assert.deepEqual(result, {
      ok: true,
      value: [
        { path: "src/base.ts", viewedState: "VIEWED" },
        { path: "src/next.ts", viewedState: "UNVIEWED" },
        { path: "src/changed.ts", viewedState: "DISMISSED" },
      ],
    });
    const calls = await readFile(fixture.log, "utf8");
    assert.match(calls, /after=cursor-1/u, "the file connection is paginated until complete");
  });
});

test("saved-token review inbox reads use the host GraphQL endpoint and the saved credential", async () => {
  await withFixture(async (fixture) => {
    const emptyBin = join(fixture.ghDir, "empty-bin");
    await mkdir(emptyBin);
    const store: GitHubCredentialStore = {
      async load(key) {
        return key === "github:token:github.com" ? "test-token" : null;
      },
      async save() {},
      async delete() {},
    };
    let capturedUrl = "";
    let capturedInit: RequestInit | undefined;
    const fetch: typeof globalThis.fetch = async (input, init) => {
      capturedUrl = String(input);
      capturedInit = init;
      return new Response(JSON.stringify(INBOX), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    };
    const result = await serviceFor(fixture, {
      path: `${emptyBin}:/usr/bin:/bin`,
      store,
      fetch,
    }).listPullRequestReviewInbox({ workspacePath: fixture.repo, filter: "assigned" });
    assert.equal(result.ok, true);
    assert.equal(capturedUrl, "https://api.github.com/graphql");
    assert.match(
      new Headers(capturedInit?.headers).get("authorization") ?? "",
      /^Bearer test-token$/u,
    );
    assert.match(String(capturedInit?.body), /assignee:@me/u);
  });
});
