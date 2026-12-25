// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3404 (T3 Code v0.1.14): structured chat table multi-cell copy & persistent workspace-isolated PR diff expansion.
import assert from "node:assert/strict";
import test from "node:test";
import { formatStructuredTableRowsForCopy } from "../src/components/ai-elements/markdownTableSelectionCopy.ts";
import {
  createPullRequestDiffExpansionStore,
  pullRequestDiffExpansionKey,
} from "../src/git-action-menu/pullRequestDiffExpansionStore.ts";

function createMemoryStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string) {
      return map.get(key) ?? null;
    },
    key(index: number) {
      return Array.from(map.keys())[index] ?? null;
    },
    removeItem(key: string) {
      map.delete(key);
    },
    setItem(key: string, value: string) {
      map.set(key, value);
    },
  };
}

test("row 3404 clause 2: multi-cell table selection produces structured TSV, Markdown, and HTML while single-cell returns null", () => {
  assert.equal(
    formatStructuredTableRowsForCopy([{ cells: [{ tagName: "TD", textContent: "single cell" }] }]),
    null,
  );

  const payload = formatStructuredTableRowsForCopy([
    {
      cells: [
        { tagName: "TH", textContent: "Model" },
        { tagName: "TH", textContent: "Tok/s" },
      ],
    },
    {
      cells: [
        { tagName: "TD", textContent: "Nonian 1.0" },
        { tagName: "TD", textContent: "142.5" },
      ],
    },
    {
      cells: [
        { tagName: "TD", textContent: "Qwen4-35B | MLX" },
        { tagName: "TD", textContent: "98.0" },
      ],
    },
  ]);

  assert.ok(payload);
  assert.equal(payload.rowCount, 3);
  assert.equal(payload.cellCount, 6);
  assert.equal(payload.tsv, "Model\tTok/s\nNonian 1.0\t142.5\nQwen4-35B | MLX\t98.0");
  assert.match(payload.markdown, /^\| Model/m);
  assert.match(payload.markdown, /Qwen4-35B \\\| MLX/);
  assert.match(payload.html, /^<table><tbody><tr><th>Model<\/th><th>Tok\/s<\/th><\/tr>/);
});

test("row 3404 clause 4: PR diff expansion persists across reload and isolates identical paths across workspace identities", () => {
  const storage = createMemoryStorage();
  const keyLocal = pullRequestDiffExpansionKey("/srv/app", undefined, 42, "https://github.com/org/repo/pull/42");
  const keyRemote = pullRequestDiffExpansionKey(
    "/srv/app",
    "remote:ssh:host-a:22:u:/srv/app",
    42,
    "https://github.com/org/repo/pull/42",
  );
  assert.notEqual(keyLocal, keyRemote);

  const storeA = createPullRequestDiffExpansionStore(() => storage);
  storeA.setExpanded(keyLocal, "src/index.ts", true);
  storeA.setExpanded(keyLocal, "src/server.ts", true);
  storeA.setExpanded(keyRemote, "src/remote-only.ts", true);

  // Fresh store simulates reload / dialog reopen.
  const storeB = createPullRequestDiffExpansionStore(() => storage);
  assert.equal(storeB.isExpanded(keyLocal, "src/index.ts"), true);
  assert.equal(storeB.isExpanded(keyLocal, "src/server.ts"), true);
  assert.equal(storeB.isExpanded(keyLocal, "src/remote-only.ts"), false);
  assert.equal(storeB.isExpanded(keyRemote, "src/remote-only.ts"), true);

  storeB.setExpanded(keyLocal, "src/index.ts", false);
  storeB.pruneToFiles(keyLocal, ["src/server.ts"]);
  const storeC = createPullRequestDiffExpansionStore(() => storage);
  assert.equal(storeC.isExpanded(keyLocal, "src/index.ts"), false);
  assert.equal(storeC.isExpanded(keyLocal, "src/server.ts"), true);
});
