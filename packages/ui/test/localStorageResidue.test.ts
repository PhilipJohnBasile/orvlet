// Run with: pnpm exec tsx --test test/localStorageResidue.test.ts (from packages/ui)
// After a deletion the renderer asks the platform once to rewrite its localStorage files
// (specs/task-history-deletion.md, "App window storage"): several deletions in a row share one call,
// and a platform without the operation is a no-op.
import assert from "node:assert/strict";
import test from "node:test";
import { purgeLocalStorageResidueSoon } from "../src/lib/localStorageResidue.ts";

test("deletions within the delay share one purge; no platform operation is a no-op", async () => {
  let calls = 0;
  const platform = {
    purgeLocalStorageResidue: async () => {
      calls += 1;
      return { purged: true, keys: 3 };
    },
  };
  purgeLocalStorageResidueSoon(platform);
  purgeLocalStorageResidueSoon(platform);
  purgeLocalStorageResidueSoon(platform);
  purgeLocalStorageResidueSoon(null);
  purgeLocalStorageResidueSoon({});
  await new Promise((done) => setTimeout(done, 700));
  assert.equal(calls, 1);
  purgeLocalStorageResidueSoon(platform);
  await new Promise((done) => setTimeout(done, 700));
  assert.equal(calls, 2);
});
