// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/services/test/reviewFeedbackMemory.row1714.test.ts
// Row 1714 (specs/review-feedback-memory.md), Local Host side: resolved review threads of a pull
// request (the GitHub adapter's answer is scripted; Git and the Tree-sitter parser are real) are bound
// to the definition each comment addressed and to its text at the pull request's head; unresolved
// threads, lines outside a definition, removed symbols and commits missing from the clone are
// reported; saving hands exactly the chosen bindings to the CLI memory store's folder for the project.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFile } from "node:child_process";
import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { basename, dirname, join } from "node:path";
import test from "node:test";
import { promisify } from "node:util";
import { checkReviewBinding, type GitHubPullRequestReviewThreads, type OrvletMemoryRevision } from "@orvlet/shared";
import { resolveProjectMemoryRoot } from "../../../apps/orvlet-cli/packages/core/src/memory/project-root.ts";
import { createCodeMapParser } from "../src/code-map/codeMapParser.js";
import { createGitCommandProvider } from "../src/git/providers/gitCommandProvider.js";
import { createReviewFeedbackMemoryHost } from "../src/memory/reviewFeedbackMemory.js";

const run = promisify(execFile);
const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: "T", GIT_AUTHOR_EMAIL: "t@example.invalid", GIT_COMMITTER_NAME: "T", GIT_COMMITTER_EMAIL: "t@example.invalid" };

const BEFORE = [
  "export class Store {",
  "  private readonly values = new Map<string, string>();",
  "",
  "  set(key: string, value: string): void {",
  "    this.values.set(key, value);",
  "  }",
  "",
  "  clear(): void {",
  "    this.values.clear();",
  "  }",
  "}",
  "",
  "export const VERSION = 1;",
  "",
].join("\n");
const AFTER = BEFORE.replace("    this.values.set(key, value);", '    if (!key) throw new Error("empty key");\n    this.values.set(key, value);').replace("  clear(): void {\n    this.values.clear();\n  }\n", "");

async function commit(repo: string, text: string, message: string): Promise<string> {
  await writeFile(join(repo, "src", "store.ts"), text);
  await run("git", ["add", "."], { cwd: repo });
  await run("git", ["-c", "commit.gpgsign=false", "commit", "-q", "-m", message], { cwd: repo, env: GIT_ENV });
  return (await run("git", ["rev-parse", "HEAD"], { cwd: repo })).stdout.trim();
}

test("preview binds resolved comments to their symbols at the pull request's head and save hands them to the project's memory folder", async () => {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-1714-")));
  const repo = join(base, "store-lib");
  try {
    await mkdir(join(repo, "src"), { recursive: true });
    await run("git", ["init", "-q", "-b", "main"], { cwd: repo });
    await run("git", ["remote", "add", "origin", "https://github.com/owner/store-lib.git"], { cwd: repo });
    const commented = await commit(repo, BEFORE, "before review");
    const head = await commit(repo, AFTER, "address review");
    const thread = (overrides: Partial<GitHubPullRequestReviewThreads["threads"][number]> & { line?: number }) => ({
      isResolved: true,
      resolvedBy: "author-bo",
      path: "src/store.ts",
      originalLine: overrides.line ?? 5,
      comment: { id: String(1000 + (overrides.line ?? 5)), author: "reviewer-ana", body: "Reject empty keys before writing.", url: `https://github.com/owner/store-lib/pull/42#discussion_r${1000 + (overrides.line ?? 5)}`, originalCommit: commented },
      ...overrides,
    });
    const threads: GitHubPullRequestReviewThreads = {
      number: 42,
      title: "Store fixes",
      headCommit: head,
      truncated: false,
      threads: [
        thread({}),
        thread({ isResolved: false, line: 4 }),
        thread({ line: 12 }),
        thread({ line: 9 }),
        { ...thread({ line: 6 }), comment: { ...thread({ line: 6 }).comment!, originalCommit: "c".repeat(40) } },
      ],
    };
    const revisions: Array<{ workspaceId: string; revision: OrvletMemoryRevision }> = [];
    const host = createReviewFeedbackMemoryHost({
      github: { getReviewThreads: async (request) => (request.number === 42 ? { ok: true, value: threads } : { ok: false, error: { code: "not-found", message: "Pull request #7 was not found on GitHub." } }) },
      git: createGitCommandProvider(),
      createParser: createCodeMapParser,
      dataRoot: () => join(base, "data"),
      revise: async (params) => {
        revisions.push(params);
        return { message: "saved", revision: 1 };
      },
    });
    const preview = await host.preview({ workspacePath: repo, pullRequest: 42 });
    assert.equal(preview.repository, "owner/store-lib");
    assert.equal(preview.headCommit, head);
    assert.equal(preview.unresolvedThreads, 1);
    assert.equal(preview.bindings.length, 1);
    const [bound] = preview.bindings;
    assert.equal(bound!.symbol.name, "Store.set");
    assert.equal(bound!.symbol.kind, "method");
    assert.equal(bound!.commit, head);
    assert.equal(bound!.commentedCommit, commented);
    assert.equal(bound!.root, repo);
    assert.equal(bound!.symbol.startLine, 4);
    assert.equal(bound!.symbol.endLine, 7, "the definition's extent at the head (the fix added a line)");
    const sha = (text: string) => createHash("sha256").update(text, "utf8").digest("hex");
    assert.equal(checkReviewBinding(AFTER, bound!.symbol, sha).state, "unchanged");
    assert.equal(checkReviewBinding(BEFORE, bound!.symbol, sha).state, "changed", "the pre-review text is a different symbol text");
    assert.deepEqual(
      preview.skipped.map((item) => item.reason),
      [
        "Line 12 is not inside a definition.",
        "Store.clear no longer exists at the pull request's head.",
        "Commit cccccccccccc is not in this clone; fetch the pull request first.",
      ],
    );
    await assert.rejects(host.preview({ workspacePath: repo, pullRequest: 7 }), /was not found on GitHub/u);
    await assert.rejects(host.preview({ workspacePath: repo, workspaceIdentity: "remote:ssh:box", pullRequest: 42 }), /local projects only/u);

    await host.save({ workspacePath: repo, bindings: preview.bindings });
    assert.equal(revisions.length, 1);
    const cliFolder = basename(dirname(resolveProjectMemoryRoot({ cliStorageRoot: join(base, "data", "cli"), workspacePath: repo })));
    assert.equal(revisions[0]!.workspaceId, cliFolder, "the same folder the CLI uses for this project");
    assert.deepEqual(revisions[0]!.revision, { action: "retainReviewFeedback", bindings: preview.bindings });
  } finally {
    await rm(base, { recursive: true, force: true });
  }
});
