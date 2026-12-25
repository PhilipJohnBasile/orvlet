// Run with: pnpm exec tsx --test packages/ui/test/gitAutoFetch.row3205.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { gitAutoFetchIntervalMs, shouldStartGitAutoFetch } from "../src/lib/gitAutoFetch.ts";

test("only the offered minute choices turn the fetch on; anything else is Off", () => {
  assert.equal(gitAutoFetchIntervalMs(undefined), null);
  assert.equal(gitAutoFetchIntervalMs(0), null);
  assert.equal(gitAutoFetchIntervalMs(7), null);
  assert.equal(gitAutoFetchIntervalMs("5"), null);
  assert.equal(gitAutoFetchIntervalMs(5), 300_000);
  assert.equal(gitAutoFetchIntervalMs(60), 3_600_000);
});

test("a tick fetches once per interval, never while hidden, disabled or already fetching", () => {
  const base = { enabled: true, visible: true, inFlight: false, lastStartedAt: null, now: 1_000, intervalMs: 300_000 };
  assert.equal(shouldStartGitAutoFetch(base), true, "the first tick fetches");
  assert.equal(shouldStartGitAutoFetch({ ...base, lastStartedAt: 1_000, now: 200_000 }), false, "too early");
  assert.equal(shouldStartGitAutoFetch({ ...base, lastStartedAt: 1_000, now: 301_000 }), true, "interval elapsed");
  assert.equal(shouldStartGitAutoFetch({ ...base, visible: false }), false);
  assert.equal(shouldStartGitAutoFetch({ ...base, enabled: false }), false);
  assert.equal(shouldStartGitAutoFetch({ ...base, inFlight: true }), false);
});
