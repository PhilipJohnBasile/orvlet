// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/usageSessionExplorer.row2426.test.tsx
// specs/model-cost-and-budgets.md "Session explorer" (row 2426): per-chat tokens, responses, errors and
// time span, filterable by title or folder, computed from the local usage snapshot.
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { AppUsageSnapshot } from "@orvlet/shared";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { AppUsageSessionExplorer } from "../src/settings/usage-stats/AppUsageSessionExplorer.js";
import {
  DEFAULT_USAGE_SESSION_FILTER,
  filterUsageSessions,
  formatUsageSessionSpan,
  type UsageSessionRow,
} from "../src/settings/usage-stats/usageSessionExplorerModel.js";

const MIN = 60_000;
const rows: UsageSessionRow[] = [
  { sessionId: "s1", title: "Refactor parser", directory: "/Users/a/app", totalTokens: 9_000, requestCount: 4, costUsd: 0.02, unpricedTokens: 0, lastActiveAt: 100 * MIN, firstActiveAt: 88 * MIN, errorCount: 0 },
  { sessionId: "s2", title: "Fix build", directory: "/Users/a/site", totalTokens: 5_000, requestCount: 2, costUsd: null, unpricedTokens: 5_000, lastActiveAt: 300 * MIN, firstActiveAt: 120 * MIN, errorCount: 2 },
  { sessionId: "s3", title: "", directory: "/Users/a/app", totalTokens: 100, requestCount: 1, costUsd: 0, unpricedTokens: 0, lastActiveAt: 200 * MIN },
];

test("filters by title or folder, by errors, and sorts", () => {
  const ids = (filter: Partial<typeof DEFAULT_USAGE_SESSION_FILTER>) =>
    filterUsageSessions(rows, { ...DEFAULT_USAGE_SESSION_FILTER, ...filter }).map((row) => row.sessionId);
  assert.deepEqual(ids({}), ["s1", "s2", "s3"], "most tokens first");
  assert.deepEqual(ids({ query: "PARSER" }), ["s1"], "title, ignoring case");
  assert.deepEqual(ids({ query: "/site" }), ["s2"], "folder");
  assert.deepEqual(ids({ errorsOnly: true }), ["s2"], "only chats with errors; a host without counts means none");
  assert.deepEqual(ids({ sort: "recent" }), ["s2", "s3", "s1"]);
  assert.deepEqual(ids({ sort: "errors" }), ["s2", "s3", "s1"], "ties by most recent");
  assert.deepEqual(ids({ query: "nothing" }), []);
});

test("the span runs from the first to the last request", () => {
  assert.equal(formatUsageSessionSpan(rows[0]!), "12 min");
  assert.equal(formatUsageSessionSpan(rows[1]!), "3 h 0 min");
  assert.equal(formatUsageSessionSpan(rows[2]!), "—", "an older host sends no first request time");
  assert.equal(formatUsageSessionSpan({ firstActiveAt: 5 * 24 * 60 * MIN, lastActiveAt: 7 * 24 * 60 * MIN + 4 * 60 * MIN }), "2 d 4 h");
  assert.equal(formatUsageSessionSpan({ firstActiveAt: 10, lastActiveAt: 20 }), "under 1 min");
});

test("the explorer lists every chat with tokens, responses, errors and span, and filters as the user types", async () => {
  const snapshot = { topTasks: rows } as unknown as AppUsageSnapshot;
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OrvletIntlProvider><AppUsageSessionExplorer snapshot={snapshot} /></OrvletIntlProvider>));
    const shown = () => [...container.querySelectorAll("[data-usage-session]")].map((node) => node.getAttribute("data-usage-session"));
    assert.deepEqual(shown(), ["s1", "s2", "s3"]);
    const first = container.querySelector('[data-usage-session="s1"]')!.textContent!;
    assert.match(first, /Refactor parser/);
    assert.match(first, /4 responses/);
    assert.match(first, /no errors/);
    assert.match(first, /12 min/);
    assert.match(container.querySelector('[data-usage-session="s2"]')!.textContent!, /2 errors/);
    assert.match(container.textContent!, /3 of 3 sessions/);

    const input = container.querySelector<HTMLInputElement>("[data-usage-session-filter]")!;
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "build");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.deepEqual(shown(), ["s2"]);
    assert.match(container.textContent!, /1 of 3 sessions/);
    await act(async () => {
      const setter = Object.getOwnPropertyDescriptor(testDom.window.HTMLInputElement.prototype, "value")!.set!;
      setter.call(input, "zzz");
      input.dispatchEvent(new testDom.window.Event("input", { bubbles: true }));
    });
    assert.ok(container.querySelector("[data-usage-session-empty]"));
  } finally {
    await act(async () => root.unmount());
  }
});

test("no rows, no explorer", async () => {
  const container = testDom.window.document.getElementById("root")!;
  const root = createRoot(container);
  try {
    await act(async () => root.render(<OrvletIntlProvider><AppUsageSessionExplorer snapshot={{} as AppUsageSnapshot} /></OrvletIntlProvider>));
    assert.equal(container.querySelector("[data-usage-session-explorer]"), null);
  } finally {
    await act(async () => root.unmount());
  }
});
