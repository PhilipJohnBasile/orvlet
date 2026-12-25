// Run with: pnpm exec tsx --test packages/shared/test/background-sessions.row2769.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { filterBackgroundSessions, resolveBackgroundSession, type BackgroundSessionLike } from "../src/background-sessions.js";

const items: BackgroundSessionLike[] = [
  { id: "run-aaa111", name: "docs-build", task: "Build the documentation site", state: "running" },
  { id: "run-bbb222", name: "docs-lint", task: "Lint markdown", state: "finished" },
  { id: "run-ccc333", name: "api-tests", task: "Run the API test suite", state: "failed" },
];

test("filter matches name, id or task text, all words required", () => {
  assert.equal(filterBackgroundSessions(items, "").length, 3);
  assert.deepEqual(filterBackgroundSessions(items, "docs").map((i) => i.id), ["run-aaa111", "run-bbb222"]);
  assert.deepEqual(filterBackgroundSessions(items, "SUITE api").map((i) => i.id), ["run-ccc333"]);
  assert.deepEqual(filterBackgroundSessions(items, "bbb").map((i) => i.id), ["run-bbb222"]);
  assert.equal(filterBackgroundSessions(items, "nothing here").length, 0);
});

test("partial names resolve uniquely and ambiguity is refused", () => {
  const exact = resolveBackgroundSession(items, "docs-lint");
  assert.ok(exact.ok && exact.session.id === "run-bbb222");
  const prefix = resolveBackgroundSession(items, "api");
  assert.ok(prefix.ok && prefix.session.id === "run-ccc333");
  const substring = resolveBackgroundSession(items, "tests");
  assert.ok(substring.ok && substring.session.id === "run-ccc333");
  const ambiguous = resolveBackgroundSession(items, "docs");
  assert.ok(!ambiguous.ok && ambiguous.reason === "ambiguous" && ambiguous.matches.length === 2);
  const none = resolveBackgroundSession(items, "zzz");
  assert.ok(!none.ok && none.reason === "none");
  const empty = resolveBackgroundSession(items, "  ");
  assert.ok(!empty.ok && empty.reason === "empty");
});

test("an exact name wins over longer names sharing the prefix", () => {
  const more = [...items, { id: "run-ddd444", name: "docs", state: "idle" as const }];
  const r = resolveBackgroundSession(more, "docs");
  assert.ok(r.ok && r.session.id === "run-ddd444");
});
