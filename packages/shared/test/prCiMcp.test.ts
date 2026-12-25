// Run with: pnpm exec tsx --test packages/shared/test/prCiMcp.test.ts
// Pure unit tests for WS-1A PR/CI/Stack-Merge/Review-Guide MCP helpers and schemas
// (specs/agent-pr-ci-mcp-tools.md).
import assert from "node:assert/strict";
import test from "node:test";
import {
  PR_CI_INVALID_CURSOR_MESSAGE,
  decodePrCiCursor,
  matchExpectedHeadSha,
  normalizeLinkedPrState,
  paginatePrConversation,
  paginatePrDiff,
  parsePrTargetReference,
  prReadCursorSchema,
  resolveOpenPrStackPlan,
  sliceCiLogTail,
  summarizePrChecks,
} from "../src/pr-ci-mcp.js";
import { mcpBridgePrCiParamsSchemas } from "../src/mcp-bridge-pr-ci.js";

const SHA_A = "a1b2c3d4e5f60718293a4b5c6d7e8f9012345678";
const SHA_A_SIBLING = "a1b2c3d999999999999999999999999999999999";
const SHA_B = "deadbeef0123456789abcdef0123456789abcdef";

test("matchExpectedHeadSha accepts exact and unambiguous abbreviated SHAs and refuses moved, short, or ambiguous SHAs", () => {
  const exact = matchExpectedHeadSha({ liveHeadSha: SHA_A, expectedHeadSha: SHA_A.toUpperCase() });
  assert.deepEqual(exact, { ok: true, headSha: SHA_A });

  const abbrev = matchExpectedHeadSha({ liveHeadSha: SHA_A, expectedHeadSha: "a1b2c3d" });
  assert.deepEqual(abbrev, { ok: true, headSha: SHA_A });

  const disambiguated = matchExpectedHeadSha({
    liveHeadSha: SHA_A,
    expectedHeadSha: "a1b2c3d4",
    otherCandidateShas: [SHA_A_SIBLING],
  });
  assert.deepEqual(disambiguated, { ok: true, headSha: SHA_A });

  const ambiguous = matchExpectedHeadSha({
    liveHeadSha: SHA_A,
    expectedHeadSha: "a1b2c3d",
    otherCandidateShas: [SHA_A_SIBLING],
  });
  assert.equal(ambiguous.ok, false);
  if (!ambiguous.ok) assert.equal(ambiguous.code, "ambiguous-sha");

  const moved = matchExpectedHeadSha({ liveHeadSha: SHA_B, expectedHeadSha: "a1b2c3d" });
  assert.equal(moved.ok, false);
  if (!moved.ok) assert.equal(moved.code, "head-moved");

  const tooShort = matchExpectedHeadSha({ liveHeadSha: SHA_A, expectedHeadSha: "a1b2c3" });
  assert.equal(tooShort.ok, false);
  if (!tooShort.ok) assert.equal(tooShort.code, "invalid-sha");

  const nonHex = matchExpectedHeadSha({ liveHeadSha: SHA_A, expectedHeadSha: "zzzzzzz" });
  assert.equal(nonHex.ok, false);
  if (!nonHex.ok) assert.equal(nonHex.code, "invalid-sha");

  const missingLive = matchExpectedHeadSha({ liveHeadSha: null, expectedHeadSha: SHA_A });
  assert.equal(missingLive.ok, false);
  if (!missingLive.ok) assert.equal(missingLive.code, "unknown-head");
});

test("bridge param schemas enforce stack auto-merge, non-empty updates, and respond invariants", () => {
  const stackAndAuto = mcpBridgePrCiParamsSchemas["pr.merge"].safeParse({
    expectedHeadSha: "a1b2c3d",
    stack: true,
    auto: true,
  });
  assert.equal(stackAndAuto.success, true);

  assert.equal(
    mcpBridgePrCiParamsSchemas["pr.merge"].safeParse({ expectedHeadSha: SHA_A, stack: true }).success,
    true,
  );
  assert.equal(
    mcpBridgePrCiParamsSchemas["pr.merge"].safeParse({ expectedHeadSha: SHA_A, auto: true }).success,
    true,
  );

  assert.equal(mcpBridgePrCiParamsSchemas["pr.update"].safeParse({ number: 5 }).success, false);
  assert.equal(mcpBridgePrCiParamsSchemas["pr.update"].safeParse({ number: 5, ready: false }).success, true);

  assert.equal(mcpBridgePrCiParamsSchemas["pr.respond"].safeParse({ number: 5 }).success, false);
  assert.equal(mcpBridgePrCiParamsSchemas["pr.respond"].safeParse({ number: 5, resolved: true }).success, false);
  assert.equal(
    mcpBridgePrCiParamsSchemas["pr.respond"].safeParse({ number: 5, reviewThreadId: "PRRT_12345678", resolved: true }).success,
    true,
  );
  assert.equal(mcpBridgePrCiParamsSchemas["pr.respond"].safeParse({ number: 5, body: "LGTM" }).success, true);

  assert.equal(
    mcpBridgePrCiParamsSchemas["pr.guides.write"].safeParse({
      pullRequests: Array.from({ length: 21 }, (_, idx) => ({ number: idx + 1 })),
    }).success,
    false,
  );
  assert.equal(
    mcpBridgePrCiParamsSchemas["pr.guides.write"].safeParse({
      pullRequests: Array.from({ length: 20 }, (_, idx) => ({ number: idx + 1 })),
    }).success,
    true,
  );
  assert.equal(mcpBridgePrCiParamsSchemas["ci.logs"].safeParse({ tailLines: 2001 }).success, false);
  assert.equal(mcpBridgePrCiParamsSchemas["ci.logs"].safeParse({ tailLines: 2000 }).success, true);
});

test("paginatePrConversation and paginatePrDiff respect page budgets, includeResolved, and cursor validation", () => {
  const threads = [
    { id: "t1", path: "a.ts", line: 10, isResolved: true, isOutdated: false, comments: [{ author: "alice", body: "resolved", createdAt: "2026-01-01" }], moreComments: false },
    { id: "t2", path: "b.ts", line: 20, isResolved: false, isOutdated: false, comments: [{ author: "bob", body: "x".repeat(200), createdAt: "2026-01-02" }], moreComments: false },
    { id: "t3", path: "c.ts", line: 30, isResolved: false, isOutdated: false, comments: [{ author: "carol", body: "y".repeat(200), createdAt: "2026-01-03" }], moreComments: false },
  ];
  const comments = [{ id: "c1", author: "dave", body: "general note", createdAt: "2026-01-04" }];

  const page1 = paginatePrConversation({
    threads,
    comments,
    threadOffset: 0,
    commentOffset: 0,
    includeResolved: false,
    maxChars: 380,
  });
  assert.deepEqual(page1.reviewThreads.map((t) => t.id), ["t2"]);
  assert.deepEqual(page1.comments, []);
  assert.equal(page1.truncated, true);
  assert.ok(page1.nextCursor);

  const decoded1 = decodePrCiCursor(page1.nextCursor!, prReadCursorSchema);
  assert.equal(decoded1.ok, true);
  assert.equal(decoded1.ok && decoded1.value.kind, "conversation");
  if (!decoded1.ok || decoded1.value.kind !== "conversation") assert.fail("expected conversation cursor");

  const page2 = paginatePrConversation({
    threads,
    comments,
    threadOffset: decoded1.value.threadOffset,
    commentOffset: decoded1.value.commentOffset,
    includeResolved: decoded1.value.includeResolved,
    maxChars: 380,
  });
  assert.deepEqual(page2.reviewThreads.map((t) => t.id), ["t3"]);
  assert.ok(page2.nextCursor);

  const decoded2 = decodePrCiCursor(page2.nextCursor!, prReadCursorSchema);
  assert.equal(decoded2.ok, true);
  if (!decoded2.ok || decoded2.value.kind !== "conversation") assert.fail("expected conversation cursor");

  const page3 = paginatePrConversation({
    threads,
    comments,
    threadOffset: decoded2.value.threadOffset,
    commentOffset: decoded2.value.commentOffset,
    includeResolved: decoded2.value.includeResolved,
    maxChars: 380,
  });
  assert.deepEqual(page3.reviewThreads, []);
  assert.deepEqual(page3.comments.map((c) => c.id), ["c1"]);
  assert.equal(page3.nextCursor, null);

  const withResolved = paginatePrConversation({
    threads,
    comments: [],
    threadOffset: 0,
    commentOffset: 0,
    includeResolved: true,
    maxChars: 5_000,
  });
  assert.deepEqual(withResolved.reviewThreads.map((t) => t.id), ["t1", "t2", "t3"]);

  const badCursor = decodePrCiCursor("not-valid-base64!!!", prReadCursorSchema);
  assert.equal(badCursor.ok, false);
  if (!badCursor.ok) assert.equal(badCursor.message, PR_CI_INVALID_CURSOR_MESSAGE);

  const diffText = Array.from({ length: 20 }, (_, i) => `+line ${i + 1} ${"z".repeat(30)}`).join("\n");
  const d1 = paginatePrDiff({ text: diffText, providerTruncated: false, offset: 0, maxChars: 200 });
  assert.equal(d1.truncated, true);
  assert.ok(d1.nextCursor);
  const dd = decodePrCiCursor(d1.nextCursor!, prReadCursorSchema);
  assert.equal(dd.ok, true);
  if (!dd.ok || dd.value.kind !== "diff") assert.fail("expected diff cursor");
  const d2 = paginatePrDiff({ text: diffText, providerTruncated: false, offset: dd.value.offset, maxChars: 2_000 });
  assert.equal(d2.nextCursor, null);
  assert.equal(`${d1.patch}${d2.patch}`, diffText);
});

test("sliceCiLogTail strips ANSI, bounds lines and total chars", () => {
  const raw = Array.from({ length: 15 }, (_, i) => `\u001b[31merr-${i + 1}\u001b[0m`).join("\n");
  const tail = sliceCiLogTail(raw, 5, 10_000);
  assert.equal(tail.truncated, true);
  assert.equal(tail.log, "err-11\nerr-12\nerr-13\nerr-14\nerr-15");

  const charBounded = sliceCiLogTail("a".repeat(500), 200, 100);
  assert.equal(charBounded.truncated, true);
  assert.equal(charBounded.log.length, 100);
});

test("resolveOpenPrStackPlan builds bottom-up merge and rebase layers and rejects unstacked or branching graphs", () => {
  const chain = [
    { number: 10, state: "open" as const, headRefName: "feat/1", baseRefName: "main", headSha: SHA_A },
    { number: 11, state: "open" as const, headRefName: "feat/2", baseRefName: "feat/1", headSha: SHA_B },
    { number: 12, state: "open" as const, headRefName: "feat/3", baseRefName: "feat/2", headSha: SHA_A_SIBLING },
    { number: 99, state: "open" as const, headRefName: "solo", baseRefName: "main", headSha: SHA_A },
  ];
  const plan = resolveOpenPrStackPlan(chain, 11);
  assert.ok(plan);
  assert.deepEqual(plan.merge.map((l) => l.number), [10, 11]);
  assert.deepEqual(plan.rebase.map((l) => l.number), [12]);
  assert.equal(resolveOpenPrStackPlan(chain, 99), null);

  const branching = [
    ...chain,
    { number: 13, state: "open" as const, headRefName: "feat/2b", baseRefName: "feat/1", headSha: SHA_B },
  ];
  assert.equal(resolveOpenPrStackPlan(branching, 11), null);
});

test("summarizePrChecks, normalizeLinkedPrState, and parsePrTargetReference handle edge cases", () => {
  const summary = summarizePrChecks([
    { name: "unit", workflow: "CI", state: "pass", link: null, startedAt: null, completedAt: null, description: null },
    { name: "lint", workflow: "CI", state: "fail", link: null, startedAt: null, completedAt: null, description: null },
    { name: "build", workflow: null, state: "pending", link: null, startedAt: null, completedAt: null, description: null },
  ]);
  assert.deepEqual(summary, { passed: 1, pending: 1, failed: ["CI / lint"] });

  assert.equal(normalizeLinkedPrState({ state: "settled", endedAs: "merged" }), "merged");
  assert.equal(normalizeLinkedPrState({ state: "settled", endedAs: "closed" }), "closed");
  assert.equal(normalizeLinkedPrState({ state: "open" }), "open");

  const byUrl = parsePrTargetReference({ url: "https://github.com/acme/widgets/pull/42" });
  assert.equal(byUrl.ok, true);
  if (byUrl.ok) {
    assert.deepEqual(byUrl.value, {
      host: "github.com",
      owner: "acme",
      repo: "widgets",
      repository: "acme/widgets",
      number: 42,
      url: "https://github.com/acme/widgets/pull/42",
    });
  }

  const byDefault = parsePrTargetReference({ number: 7 }, { host: "ghe.local", owner: "org", repo: "app" });
  assert.equal(byDefault.ok, true);
  if (byDefault.ok) assert.equal(byDefault.value.url, "https://ghe.local/org/app/pull/7");
});
