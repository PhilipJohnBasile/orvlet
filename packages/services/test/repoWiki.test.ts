// Run with: pnpm exec tsx --test packages/services/test/repoWiki.test.ts
// Row 1619 first slice (specs/repo-wiki.md): static, cited wiki. No model runs.
import assert from "node:assert/strict";
import test from "node:test";
import {
  buildRepoWikiCatalog,
  generateRepoWiki,
  isRepoWikiGitignored,
  repoWikiJobReducer,
  type RepoWikiFile,
} from "@orvlet/shared/repo-wiki";
import { planRepoWikiRefresh, repoWikiFileHashes } from "@orvlet/shared/repo-wiki-refresh";

const files: RepoWikiFile[] = [
  {
    path: "packages/core/src/a.ts",
    text: "// head\nexport function alpha() {}\nexport class Beta {}\n",
  },
  { path: "packages/core/src/b.py", text: "def gamma():\n    pass\n" },
  { path: "README.md", text: "# Hi\n" },
  { path: ".env.production", text: "TOKEN=should-never-appear" },
  { path: "packages/core/src/linked.ts", text: "export const linked = 1;", symlink: true },
  { path: "9lives/x.ts", text: "export const nine = 1;" },
];

test("catalog comes first and excludes secret-named and symlinked files", () => {
  const catalog = buildRepoWikiCatalog(files);
  assert.equal(catalog.totalFiles, 4);
  assert.deepEqual(catalog.excluded.map((item) => item.path).sort(), [
    ".env.production",
    "packages/core/src/linked.ts",
  ]);
  const wiki = generateRepoWiki(files);
  assert.equal(wiki.staticOnly, true);
  assert.ok(!JSON.stringify(wiki).includes("should-never-appear"));
  assert.ok(!JSON.stringify(wiki.pages).includes("linked = 1"));
});

test("pages cite exact definition lines for jump-to-line", () => {
  const wiki = generateRepoWiki(files);
  const page = wiki.pages.find((candidate) => candidate.id === "packages")!;
  assert.equal(page.status, "done");
  assert.deepEqual(
    page.citations.map((citation) => `${citation.symbol}@${citation.path}:${citation.line}`),
    [
      "alpha@packages/core/src/a.ts:2",
      "Beta@packages/core/src/a.ts:3",
      "gamma@packages/core/src/b.py:1",
    ],
  );
  assert.match(page.body, /`packages\/core\/src\/a\.ts:2`/u);
  assert.match(page.diagram ?? "", /graph TD/u);
  const odd = wiki.pages.find((candidate) => candidate.id === "9lives")!;
  assert.equal(odd.diagram, undefined); // diagram failure isolated as a warning
  assert.ok(odd.warnings.length > 0 && odd.status === "done");
});

test("a failing summarize hook leaves finished pages intact", () => {
  const wiki = generateRepoWiki(files, {
    summarize: ({ group }) => {
      if (group.id === "packages") throw new Error("model timed out");
      return "Static note.";
    },
  });
  const failed = wiki.pages.find((page) => page.id === "packages")!;
  assert.equal(failed.status, "failed");
  assert.match(failed.error ?? "", /timed out/u);
  assert.equal(wiki.pages.find((page) => page.id === "index")!.status, "done");
  assert.equal(wiki.pages.find((page) => page.id === "(root)")!.status, "done");
});

test("walk-level exclusions keep .git, dependencies, build outputs and ignored files out", () => {
  const walked: RepoWikiFile[] = [
    { path: "src/app.ts", text: "export const app = 1;\n" },
    { path: "src/distUtils.ts", text: "export const kept = 1;\n" },
    { path: ".git/config", text: "[core]\n\tbare = false\n" },
    { path: "node_modules/left-pad/index.js", text: "module.exports = () => {};\n" },
    { path: "packages/x/dist/bundle.js", text: "bundled();\n" },
    { path: "packages/x/build/out.js", text: "built();\n" },
    { path: "target/debug/app.d", text: "app: src/main.rs\n" },
    { path: "notes/scratch.log", text: "noisy\n" },
    { path: "notes/keep.log", text: "kept by negation\n" },
    { path: "local.txt", text: "flagged ignored\n", ignored: true },
  ];
  const options = { gitignorePatterns: ["# comment", "*.log", "!keep.log"] };
  const catalog = buildRepoWikiCatalog(walked, options);
  const catalogued = catalog.groups.flatMap((group) => group.files).sort();
  assert.deepEqual(catalogued, ["notes/keep.log", "src/app.ts", "src/distUtils.ts"]);
  assert.equal(catalog.totalFiles, 3);
  const reasonByPath = new Map(catalog.excluded.map((item) => [item.path, item.reason]));
  assert.match(reasonByPath.get(".git/config") ?? "", /\.git/u);
  assert.match(reasonByPath.get("node_modules/left-pad/index.js") ?? "", /dependency/u);
  assert.match(reasonByPath.get("packages/x/dist/bundle.js") ?? "", /build output/u);
  assert.match(reasonByPath.get("packages/x/build/out.js") ?? "", /build output/u);
  assert.match(reasonByPath.get("target/debug/app.d") ?? "", /build output/u);
  assert.match(reasonByPath.get("notes/scratch.log") ?? "", /gitignored/u);
  assert.match(reasonByPath.get("local.txt") ?? "", /gitignored/u);
  const wiki = generateRepoWiki(walked, options);
  assert.ok(!JSON.stringify(wiki.pages).includes("bundled();"));
  assert.deepEqual(Object.keys(repoWikiFileHashes(walked, options)), catalogued);
});

test("gitignore matching is the documented pure subset; refusals beat negation", () => {
  assert.equal(isRepoWikiGitignored("a/b/c.log", ["*.log"]), true);
  assert.equal(isRepoWikiGitignored("a/b/c.log", ["*.log", "!c.log"]), false);
  assert.equal(isRepoWikiGitignored("root.txt", ["/root.txt"]), true);
  assert.equal(isRepoWikiGitignored("sub/root.txt", ["/root.txt"]), false);
  assert.equal(isRepoWikiGitignored("src/gen/x.ts", ["src/gen"]), true);
  assert.equal(isRepoWikiGitignored("other/src/gen/x.ts", ["src/gen"]), false);
  assert.equal(isRepoWikiGitignored("tmp/x.txt", ["tmp/"]), true);
  assert.equal(isRepoWikiGitignored("a/gen/b.ts", ["**/gen/*.ts"]), true);
  // A negation can never re-include a secret-named file.
  const catalog = buildRepoWikiCatalog([{ path: ".env", text: "TOKEN=x" }], {
    gitignorePatterns: ["!.env"],
  });
  assert.equal(catalog.totalFiles, 0);
  assert.match(catalog.excluded[0]?.reason ?? "", /secret/u);
});

test("refresh planning is minimal: unchanged rebuilds nothing, one change one page", () => {
  const v1: RepoWikiFile[] = [
    { path: "packages/core/a.ts", text: "export const a = 1;\n" },
    { path: "packages/core/b.ts", text: "export const b = 1;\n" },
    { path: "docs/guide.md", text: "# Guide\n" },
    { path: "node_modules/dep/index.js", text: "dep();\n" },
  ];
  const previous = repoWikiFileHashes(v1);
  assert.deepEqual(Object.keys(previous), [
    "docs/guide.md",
    "packages/core/a.ts",
    "packages/core/b.ts",
  ]);

  const unchanged = planRepoWikiRefresh(previous, [...v1].reverse());
  assert.deepEqual(unchanged.rebuildPageIds, []);
  assert.deepEqual([unchanged.added, unchanged.changed, unchanged.removed], [[], [], []]);
  assert.deepEqual(unchanged.nextHashes, previous);

  const v2 = v1.map((file) =>
    file.path === "packages/core/a.ts" ? { ...file, text: "export const a = 2;\n" } : file,
  );
  const changed = planRepoWikiRefresh(previous, v2);
  assert.deepEqual(changed.changed, ["packages/core/a.ts"]);
  assert.deepEqual(changed.rebuildPageIds, ["(architecture)", "packages"], "one change rebuilds its page and the overview");

  const v3 = [
    ...v1.filter((file) => file.path !== "docs/guide.md"),
    { path: "docs/new.md", text: "# New\n" },
  ];
  const reshaped = planRepoWikiRefresh(previous, v3);
  assert.deepEqual(reshaped.added, ["docs/new.md"]);
  assert.deepEqual(reshaped.removed, ["docs/guide.md"]);
  assert.deepEqual(reshaped.rebuildPageIds, ["(architecture)", "docs", "index"]);
});

test("one job per repo; regenerate and delete go through the reducer", () => {
  const wiki = generateRepoWiki(files);
  let step = repoWikiJobReducer({}, { kind: "start", repoId: "r1" });
  assert.equal(step.ok, true);
  step = repoWikiJobReducer(step.state, { kind: "start", repoId: "r1" });
  assert.deepEqual([step.ok, step.reason], [false, "already-running"]);
  step = repoWikiJobReducer({ runningRepoId: "r1" }, { kind: "complete", repoId: "r1", wiki });
  assert.equal(step.ok, true);
  step = repoWikiJobReducer(step.state, { kind: "regenerate", repoId: "r1" });
  assert.equal(step.ok, true);
  assert.ok(step.state.wiki); // old wiki stays until the new one completes
  step = repoWikiJobReducer({ repoId: "r1", wiki }, { kind: "delete", repoId: "r1" });
  assert.deepEqual(step.state, {});
});
