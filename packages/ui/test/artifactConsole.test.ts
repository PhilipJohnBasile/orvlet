// specs/artifacts.md "Console" and "Side by side". Run:
// pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/artifactConsole.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  ARTIFACT_CONSOLE_MAX_ENTRIES,
  ARTIFACT_CONSOLE_MAX_TEXT,
  EMPTY_ARTIFACT_CONSOLE,
  appendConsoleMessage,
  appendConsoleReload,
  consoleProblemCounts,
  consoleSourcePath,
  consoleText,
} from "../src/artifacts/artifactConsoleBuffer.js";
import {
  clampSideBySideRatio,
  sideBySideCandidates,
  sideBySideRatioForKey,
} from "../src/artifacts/sideBySideLayout.js";

const HASH = "a".repeat(64);
const HASH2 = "b".repeat(64);
const URL1 = `orvlet-artifact://task-1/${HASH}/index.html`;

test("console messages keep level, text, and only the path under the version", () => {
  let state = EMPTY_ARTIFACT_CONSOLE;
  state = appendConsoleMessage(state, { level: 1, message: "hello", line: 3, sourceId: `orvlet-artifact://task-1/${HASH}/js/app.js` });
  state = appendConsoleMessage(state, { level: 2, message: "careful", line: 0, sourceId: "https://evil.example/x.js" });
  state = appendConsoleMessage(state, { level: 3, message: "Uncaught TypeError: x is undefined", line: 9, sourceId: "file:///Users/me/secret/app.js" });
  state = appendConsoleMessage(state, { level: 0, message: "debug" });
  assert.deepEqual(
    state.entries.map((entry) => (entry.kind === "message" ? [entry.level, entry.text, entry.source, entry.line] : entry.kind)),
    [
      ["info", "hello", "js/app.js", 3],
      ["warning", "careful", undefined, undefined],
      ["error", "Uncaught TypeError: x is undefined", undefined, undefined],
      ["debug", "debug", undefined, undefined],
    ],
  );
  assert.deepEqual(consoleProblemCounts(state), { warnings: 1, errors: 1 });
  assert.equal(consoleSourcePath("/Users/me/file.js"), undefined);
  assert.match(consoleText(state), /\[info\] hello \(js\/app\.js:3\)/);
  assert.doesNotMatch(consoleText(state), /Users\/me|evil\.example/);
});

test("reloads append a separator instead of clearing, and the buffer is bounded", () => {
  let state = appendConsoleReload(EMPTY_ARTIFACT_CONSOLE, URL1);
  assert.equal(state.entries.length, 0, "no separator before the first message");
  state = appendConsoleMessage(state, { level: 3, message: "boom" });
  state = appendConsoleReload(state, `orvlet-artifact://task-1/${HASH2}/index.html`);
  assert.deepEqual(state.entries.at(-1), { kind: "separator", id: 2, text: "Reloaded (version bbbbbbbb)" });
  assert.equal(consoleProblemCounts(state).errors, 1, "errors from the previous run stay");

  const long = appendConsoleMessage(EMPTY_ARTIFACT_CONSOLE, { level: 1, message: "x".repeat(ARTIFACT_CONSOLE_MAX_TEXT + 50) });
  const first = long.entries[0]!;
  assert.equal(first.kind === "message" && first.text.length, ARTIFACT_CONSOLE_MAX_TEXT + 1);

  let many = EMPTY_ARTIFACT_CONSOLE;
  for (let index = 0; index < ARTIFACT_CONSOLE_MAX_ENTRIES + 20; index += 1) {
    many = appendConsoleMessage(many, { level: 1, message: `m${index}` });
  }
  assert.equal(many.entries.length, ARTIFACT_CONSOLE_MAX_ENTRIES);
  const oldest = many.entries[0]!;
  assert.equal(oldest.kind === "message" && oldest.text, "m20");
});

test("side by side: candidates, ratio bounds and keyboard steps", () => {
  const artifacts = [
    { path: "/w/a.html", title: "a", starred: false, updatedAt: 5 },
    { path: "/w/b.html", title: "b", starred: true, updatedAt: 1 },
    { path: "/w/c.svg", title: "c", starred: false, updatedAt: 9 },
  ];
  assert.deepEqual(sideBySideCandidates(artifacts, "/w/a.html").map((a) => a.title), ["b", "c"]);
  assert.equal(clampSideBySideRatio(0.05), 0.2);
  assert.equal(clampSideBySideRatio(0.95), 0.8);
  assert.equal(clampSideBySideRatio(Number.NaN), 0.5);
  assert.equal(sideBySideRatioForKey(0.5, "ArrowRight"), 0.55);
  assert.equal(sideBySideRatioForKey(0.22, "ArrowLeft"), 0.2);
  assert.equal(sideBySideRatioForKey(0.5, "End"), 0.8);
  assert.equal(sideBySideRatioForKey(0.5, "Enter"), null);
});
