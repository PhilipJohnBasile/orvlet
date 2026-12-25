// Run with: cd packages/ui && pnpm exec tsx --test test/highlightWorkerEngine.row2837.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  HIGHLIGHT_WORKER_REGEX_ENGINE,
  createHighlightWorkerHighlighter,
} from "../src/lib/highlightWorkerHighlighter.js";

test("the highlight worker tokenizes with Orvlet's zero-WASM native syntax engine", async () => {
  assert.equal(HIGHLIGHT_WORKER_REGEX_ENGINE, "orvlet-native");
  const highlighter = await createHighlightWorkerHighlighter(["ts"], ["github-dark"]);
  const result = highlighter.codeToTokens("const answer: number = 42;\nfunction double(n: number) { return n * 2; }", {
    lang: "ts",
    theme: "github-dark",
  });
  const tokens = result.tokens.flat();
  assert.ok(tokens.length > 0);
  assert.ok(tokens.some((token) => token.content.includes("const")));
  assert.ok(tokens.some((token) => token.color && token.color !== "inherit"));
});

test("each code theme keeps its own token colors, and an alias tokenizes like its language", async () => {
  const themes = ["github-dark", "vitesse-dark", "min-dark", "catppuccin-mocha"] as const;
  const highlighter = await createHighlightWorkerHighlighter(["ts", "py"], themes);
  const keyword = (theme: string) =>
    highlighter.codeToTokens("const a = 1;", { lang: "ts", theme }).tokens.flat().find((token) => token.content === "const")?.color;
  assert.deepEqual(themes.map(keyword), ["#ff7b72", "#4d9375", "#f97583", "#cba6f7"]);
  const python = (lang: string) => highlighter.codeToTokens("x = 1  # note", { lang, theme: "github-dark" }).tokens;
  assert.deepEqual(python("py"), python("python"));
});
