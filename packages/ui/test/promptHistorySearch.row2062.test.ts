// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/promptHistorySearch.row2062.test.ts
// specs/composer-v508-draft-history-quote-paste.md (row 2062): fuzzy ranking, highlights, scopes.
import assert from "node:assert/strict";
import test from "node:test";
import {
  fuzzyMatch,
  highlightRuns,
  rankPromptHistory,
  resolveProjectWorkspacePaths,
  type PromptHistoryHit,
  type PromptHistoryScopeContext,
} from "../src/lib/promptHistorySearch.js";

test("a fuzzy query matches a subsequence and reports the matched characters", () => {
  const match = fuzzyMatch("rvw", "Review the diff");
  assert.ok(match);
  assert.deepEqual(match!.indices.map((index) => "Review the diff"[index]), ["R", "v", "w"].map((c) => c), "R, v and w");
  assert.equal(fuzzyMatch("xyz", "Review the diff"), null);
  assert.equal(fuzzyMatch("diffs", "diff"), null, "a longer query than the text cannot match");
  assert.deepEqual(fuzzyMatch("", "anything"), { score: 0, indices: [] });
});

test("consecutive characters and word starts rank higher than scattered ones", () => {
  const tight = fuzzyMatch("fix", "please fix the build")!;
  const scattered = fuzzyMatch("fix", "find the mix of indexes")!;
  assert.ok(tight.score > scattered.score, `${tight.score} > ${scattered.score}`);
  const wordStart = fuzzyMatch("ab", "alpha beta")!;
  const inside = fuzzyMatch("ab", "xxaxxbxx")!;
  assert.ok(wordStart.score > inside.score);
});

test("whitespace in the query is ignored and case is not significant", () => {
  assert.ok(fuzzyMatch("fix bug", "FixBug now"));
  assert.deepEqual(fuzzyMatch("FIX", "fix")!.indices, [0, 1, 2]);
});

test("highlight runs group matched characters", () => {
  assert.deepEqual(highlightRuns("abcd", [0, 1, 3]), [
    { text: "ab", match: true },
    { text: "c", match: false },
    { text: "d", match: true },
  ]);
  assert.deepEqual(highlightRuns("", []), []);
});

const hit = (text: string, patch: Partial<PromptHistoryHit> = {}): PromptHistoryHit => ({
  text,
  workspacePath: "/p/a",
  taskId: "t1",
  source: "saved",
  ...patch,
});
const context: PromptHistoryScopeContext = {
  workspacePath: "/p/a",
  taskId: "t1",
  projectWorkspacePaths: new Set(["/p/a", "/p/a-wt"]),
};
const hits: PromptHistoryHit[] = [
  hit("fix login bug"),
  hit("fix login bug", { taskId: "t2" }),
  hit("fix signup", { workspacePath: "/p/a-wt", taskId: "t3" }),
  hit("fix billing", { workspacePath: "/p/other", taskId: "t4" }),
];

test("scopes: this chat, workspace, project and everywhere", () => {
  const texts = (scope: Parameters<typeof rankPromptHistory>[2]) => rankPromptHistory(hits, "", scope, context).map((h) => `${h.workspacePath}:${h.taskId}`);
  assert.deepEqual(texts("chat"), ["/p/a:t1"]);
  assert.deepEqual(texts("workspace"), ["/p/a:t1", "/p/a:t2"]);
  assert.deepEqual(texts("project"), ["/p/a:t1", "/p/a:t2", "/p/a-wt:t3"]);
  assert.deepEqual(texts("everywhere"), ["/p/a:t1", "/p/a:t2", "/p/a-wt:t3", "/p/other:t4"]);
});

test("a query ranks by score; an empty query keeps the given order; equal texts of one chat appear once", () => {
  const withDuplicate = [...hits, hit("fix login bug")];
  assert.equal(rankPromptHistory(withDuplicate, "", "everywhere", context).length, 4);
  const ranked = rankPromptHistory([hit("a fix b"), hit("fix"), hit("f i x")], "fix", "everywhere", context);
  assert.deepEqual(ranked.map((h) => h.text), ["fix", "a fix b", "f i x"]);
  assert.ok(ranked.every((h) => h.indices.length === 3));
});

test("a project is its checkout plus managed worktrees; unrelated workspaces are outside it", () => {
  const info = { "/wt/1": { parentWorkspacePath: "/p/a" }, "/wt/2": { parentWorkspacePath: "/p/a" }, "/wt/9": { parentWorkspacePath: "/p/b" } };
  assert.deepEqual([...resolveProjectWorkspacePaths("/wt/1", info)].sort(), ["/p/a", "/wt/1", "/wt/2"]);
  assert.deepEqual([...resolveProjectWorkspacePaths("/p/a", info)].sort(), ["/p/a", "/wt/1", "/wt/2"]);
  assert.deepEqual([...resolveProjectWorkspacePaths("/p/c", info)], ["/p/c"]);
});

test("row 2062: a saved record without a chat does not repeat the same prompt of a listed chat", () => {
  const hits = [
    { text: "Refactor payments", workspacePath: "/w", taskId: "t1", source: "run" as const },
    { text: "Refactor payments", workspacePath: "/w", source: "saved" as const },
  ] as never;
  const ranked = rankPromptHistory(hits, "", "everywhere", { workspacePath: "/w", projectWorkspacePaths: new Set(["/w"]) } as never);
  assert.equal(ranked.length, 1);
});

test("row 2062: a first prompt of a new chat takes the chat id of its saved record", () => {
  const hits = [
    { text: "First ever", workspacePath: "/w", source: "run" as const },
    { text: "First ever", workspacePath: "/w", taskId: "sess_1", source: "saved" as const },
  ] as never;
  const ranked = rankPromptHistory(hits, "", "everywhere", { workspacePath: "/w", projectWorkspacePaths: new Set(["/w"]) } as never);
  assert.equal(ranked.length, 1);
  assert.equal(ranked[0]?.taskId, "sess_1");
});
