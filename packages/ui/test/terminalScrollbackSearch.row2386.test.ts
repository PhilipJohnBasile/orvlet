// specs/terminal-search.md ("One search box", row 2386): terminal scrollback matches for the Command Center.
import assert from "node:assert/strict";
import test from "node:test";
import {
  terminalMatchQuery,
  searchTerminalScrollbacks,
  type TerminalScrollbackSource,
} from "../src/terminal/terminalScrollbackSearch.js";

const sources: TerminalScrollbackSource[] = [
  { sessionId: "a", label: "build", lines: ["npm run build", "", "error: ZEBRAFRUIT missing", "done"] },
  { sessionId: "b", label: "server", lines: ["listening on 3000", "zebrafruit request", "zebrafruit again", "zebrafruit third", "zebrafruit fourth"] },
];

test("finds a case-insensitive literal in every terminal with a line number and snippet", () => {
  const matches = searchTerminalScrollbacks(sources, "zebrafruit");
  assert.equal(matches.length, 4, "three in the server, one in the build");
  assert.deepEqual(
    matches.map((match) => [match.sessionId, match.lineNumber]),
    [
      ["a", 3],
      ["b", 2],
      ["b", 3],
      ["b", 4],
    ],
  );
  assert.equal(matches[0]!.snippet, "error: ZEBRAFRUIT missing");
  assert.equal(matches[0]!.column, 7);
  assert.equal(matches[0]!.label, "build");
});

test("stops at the per-terminal and total limits", () => {
  assert.equal(searchTerminalScrollbacks(sources, "zebrafruit", { perTerminal: 2 }).length, 3);
  assert.equal(searchTerminalScrollbacks(sources, "zebrafruit", { total: 2 }).length, 2);
  assert.equal(searchTerminalScrollbacks(sources, "zebrafruit", { perTerminal: 1, total: 1 }).length, 1);
});

test("adds ellipses around a long line and keeps the query trimmed", () => {
  const long = `${"a".repeat(100)}NEEDLE${"b".repeat(100)}`;
  const [match] = searchTerminalScrollbacks([{ sessionId: "x", label: "x", lines: [long] }], "  needle  ", { context: 5 });
  assert.equal(match!.snippet, "…aaaaaNEEDLEbbbbb…");
  assert.equal(terminalMatchQuery("  needle  "), "needle");
});

test("an empty query, blank lines and no matches return nothing", () => {
  assert.deepEqual(searchTerminalScrollbacks(sources, "   "), []);
  assert.deepEqual(searchTerminalScrollbacks(sources, "not-there"), []);
  assert.deepEqual(searchTerminalScrollbacks([{ sessionId: "e", label: "e", lines: ["", "   "] }], "x"), []);
});
