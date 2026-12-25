// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Review scope status cache (specs/pr-follow-up-actions.md, row 2109): a scope already read in this window
// paints at once from the cache while the Host read is still pending, then refreshes; a vanished-commit
// rejection drops the entry. Run with: cd packages/ui && pnpm exec tsx --test test/reviewScopeCache.row2109.test.tsx
import { testDom } from "./domGlobals.js";
import assert from "node:assert/strict";
import test from "node:test";
import React, { act } from "react";
import { createRoot } from "react-dom/client";
import type { RevisionReviewDiff } from "@orvlet/shared";
import type { IGitService } from "@orvlet/services";
import { OrvletIntlProvider } from "../src/i18n/IntlProvider.js";
import { useRevisionScope, type ReviewScopeState } from "../src/GitPane/useReviewScopes.js";

const count = (state: ReviewScopeState) => state.dataset?.sections.reduce((sum, section) => sum + section.changes.length, 0) ?? 0;

function mount(element: React.ReactElement) {
  const document = testDom.window.document;
  const container = document.createElement("div");
  document.getElementById("root")!.appendChild(container);
  const root = createRoot(container);
  const render = (next: React.ReactElement) => act(async () => root.render(<OrvletIntlProvider>{next}</OrvletIntlProvider>));
  return { render, unmount: () => act(async () => root.unmount()), first: render(element) };
}

const diff = (name: string): RevisionReviewDiff => ({
  label: `changes in ${name}`,
  baseRef: "main",
  headRef: name,
  baseCommit: "a".repeat(40),
  headCommit: "b".repeat(40),
  files: [{ path: `${name}.txt`, status: "added", additions: 1, deletions: 0, patch: `@@ -0,0 +1 @@\n+${name}\n` } as never],
  truncated: false,
});

test("a scope read before paints from the cache while the refresh is pending, then refreshes; a vanished commit drops it", async () => {
  const pending: Array<{ target: string; resolve: (value: RevisionReviewDiff) => void; reject: (error: Error) => void }> = [];
  const gitService = {
    getRevisionReviewDiff: ({ target }: { target: string }) => new Promise<RevisionReviewDiff>((resolve, reject) => pending.push({ target, resolve, reject })),
  } as unknown as IGitService;
  let latest: ReviewScopeState = { status: "idle", dataset: null, error: null };
  function Probe({ target, token }: { target: string | null; token: number }) {
    latest = useRevisionScope({ gitService, workspacePath: "/w", sourceId: "branch", target, refreshToken: token });
    return null;
  }
  const m = mount(<></>);
  await m.first;

  // First read: loading, nothing cached.
  await m.render(<Probe target="main...one" token={0} />);
  assert.equal(latest.status, "loading");
  assert.equal(latest.dataset, null);
  await act(async () => pending[0]!.resolve(diff("one")));
  assert.equal(latest.status, "ready");
  assert.equal(count(latest), 1);

  // Another scope, then back: the first scope is ready at once, before its refresh answers.
  await m.render(<Probe target="main...two" token={0} />);
  assert.equal(latest.status, "loading", "a scope never read still loads");
  await act(async () => pending[1]!.resolve(diff("two")));
  await m.render(<Probe target="main...one" token={0} />);
  assert.equal(latest.status, "ready", "seeded from the cache on first paint");
  assert.equal(count(latest), 1);
  const refresh = pending.at(-1)!;
  assert.equal(refresh.target, "main...one", "and refreshed from the Host");
  await act(async () => refresh.resolve({ ...diff("one"), files: [...diff("one").files, ...diff("extra").files] }));
  assert.equal(count(latest), 2, "the refreshed answer replaces the cached one");

  // A vanished commit drops the entry: the next open loads again instead of showing a dead scope.
  await m.render(<Probe target="main...one" token={1} />);
  await act(async () => pending.at(-1)!.reject(new Error("main...one is not a branch or commit in this repository")));
  assert.equal(latest.status, "error");
  await m.render(<Probe target="main...two" token={1} />);
  await act(async () => pending.at(-1)!.resolve(diff("two")));
  await m.render(<Probe target="main...one" token={2} />);
  assert.equal(latest.status, "loading", "the dropped entry is not served");
  await act(async () => pending.at(-1)!.resolve(diff("one")));
  await m.unmount();
});
