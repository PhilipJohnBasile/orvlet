// Run with: pnpm exec tsx --test packages/services/test/repoWikiPlannerRow1619.test.ts
// Row 1619 second slice (specs/repo-wiki.md): walk-level exclusions + change-only
// refresh planner. Pure — no model, no filesystem.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRepoWikiCatalog,
  generateRepoWiki,
  isRepoWikiGitignored,
  type RepoWikiFile,
} from "@orvlet/shared/repo-wiki";
import {
  planRepoWikiRefresh,
  repoWikiFileContentHash,
  repoWikiFileHashes,
} from "@orvlet/shared/repo-wiki-refresh";

const base: RepoWikiFile[] = [
  { path: "packages/core/src/a.ts", text: "export function alpha() {}\n" },
  { path: "packages/core/src/b.ts", text: "export function beta() {}\n" },
  { path: "apps/cli/main.ts", text: "export function main() {}\n" },
  { path: "README.md", text: "# Title\n" },
];

test("walk exclusions: .git, node_modules, dist and gitignored files never reach the catalog", () => {
  const files: RepoWikiFile[] = [
    ...base,
    { path: ".git/config", text: "[core]\n" },
    { path: "packages/core/node_modules/dep/index.js", text: "module.exports = {};\n" },
    { path: "packages/x/dist/bundle.js", text: "bundled();\n" },
    { path: "src/distUtils.ts", text: "export const kept = 1;\n" },
    { path: "scratch/notes.txt", text: "ignored words\n", ignored: true },
    { path: "logs/run.log", text: "log line\n" },
  ];
  const catalog = buildRepoWikiCatalog(files, { gitignorePatterns: ["*.log"] });
  const included = catalog.groups.flatMap((group) => group.files);
  assert.ok(included.includes("src/distUtils.ts"), "segment match must not over-exclude");
  for (const path of [
    ".git/config",
    "packages/core/node_modules/dep/index.js",
    "packages/x/dist/bundle.js",
    "scratch/notes.txt",
    "logs/run.log",
  ]) {
    assert.ok(!included.includes(path), `${path} must not be catalogued`);
    assert.ok(catalog.excluded.some((entry) => entry.path === path), `${path} needs a reason`);
  }
  const wiki = generateRepoWiki(files, { gitignorePatterns: ["*.log"] });
  const bodies = wiki.pages.map((page) => page.body).join("\n");
  assert.ok(!bodies.includes("ignored words"), "excluded text must not reach any page");
  assert.ok(!bodies.includes("bundled();"), "build output must not reach any page");
});

test("gitignore subset: negation wins last, comments skipped, dir patterns match prefixes", () => {
  const patterns = ["# comment", "", "*.tmp", "build/", "!keep.tmp", "/root-only.txt", "docs/**"];
  assert.equal(isRepoWikiGitignored("a/b.tmp", patterns), true);
  assert.equal(isRepoWikiGitignored("keep.tmp", patterns), false);
  assert.equal(isRepoWikiGitignored("x/build/out.js", patterns), true);
  assert.equal(isRepoWikiGitignored("root-only.txt", patterns), true);
  assert.equal(isRepoWikiGitignored("sub/root-only.txt", patterns), false);
  assert.equal(isRepoWikiGitignored("docs/deep/page.md", patterns), true);
});

test("refresh planner: an unchanged repo rebuilds nothing", () => {
  const previous = repoWikiFileHashes(base);
  const plan = planRepoWikiRefresh(previous, [...base].reverse());
  assert.deepEqual(plan.added, []);
  assert.deepEqual(plan.changed, []);
  assert.deepEqual(plan.removed, []);
  assert.deepEqual(plan.rebuildPageIds, []);
  assert.deepEqual(plan.unchanged, base.map((file) => file.path).sort());
});

test("refresh planner: one content change rebuilds only its group page, not the index", () => {
  const previous = repoWikiFileHashes(base);
  const next = base.map((file) =>
    file.path.endsWith("/a.ts") ? { ...file, text: "export function alpha2() {}\n" } : file,
  );
  const plan = planRepoWikiRefresh(previous, next);
  assert.deepEqual(plan.changed, ["packages/core/src/a.ts"]);
  assert.deepEqual(plan.rebuildPageIds, ["(architecture)", "packages"]);
});

test("refresh planner: added and removed files rebuild their groups plus the index", () => {
  const previous = repoWikiFileHashes(base);
  const next = [
    ...base.filter((file) => file.path !== "apps/cli/main.ts"),
    { path: "tools/new/tool.ts", text: "export const t = 1;\n" },
  ];
  const plan = planRepoWikiRefresh(previous, next);
  assert.deepEqual(plan.added, ["tools/new/tool.ts"]);
  assert.deepEqual(plan.removed, ["apps/cli/main.ts"]);
  assert.deepEqual(plan.rebuildPageIds, ["(architecture)", "apps", "index", "tools"]);
  assert.equal("apps/cli/main.ts" in plan.nextHashes, false);
});

test("refresh planner: excluded-file churn never causes a rebuild", () => {
  const previous = repoWikiFileHashes(base);
  const next: RepoWikiFile[] = [
    ...base,
    { path: ".git/HEAD", text: "ref: refs/heads/main\n" },
    { path: "packages/core/dist/new.js", text: "newBundle();\n" },
  ];
  const plan = planRepoWikiRefresh(previous, next);
  assert.deepEqual(plan.added, []);
  assert.deepEqual(plan.rebuildPageIds, []);
  assert.equal(Object.keys(plan.nextHashes).length, base.length);
});

test("content hash is stable, distinct per content, and unicode-safe", () => {
  assert.equal(repoWikiFileContentHash("same"), repoWikiFileContentHash("same"));
  assert.notEqual(repoWikiFileContentHash("same"), repoWikiFileContentHash("diff"));
  assert.notEqual(repoWikiFileContentHash("café"), repoWikiFileContentHash("cafe"));
  assert.match(repoWikiFileContentHash("x"), /^[0-9a-f]{16}$/u);
});
