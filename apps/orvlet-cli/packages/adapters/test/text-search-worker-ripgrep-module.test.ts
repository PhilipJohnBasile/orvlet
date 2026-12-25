// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/adapters/test/text-search-worker-ripgrep-module.test.ts
// specs/standalone-desktop.md, "Agent and helper discovery": the in-process search worker loads ripgrep
// only from the module resolved beside its own code. Outside a development runtime it never falls back
// to a bare `import("ripgrep")`, which would resolve against the working directory (any checkout).
import assert from "node:assert/strict";
import test from "node:test";
import { resolveRipgrepModule, runBundledRipgrepWorker } from "../src/fs/text-search-worker.ts";

const unresolvable = () => {
  throw new Error("Cannot find module 'ripgrep'");
};

test("the module resolved beside the worker's own code is used in every runtime", () => {
  for (const env of [{ ORVLET_RUNTIME_ENV: "production" }, { ORVLET_RUNTIME_ENV: "development" }, {}]) {
    assert.equal(
      resolveRipgrepModule({ env, resolveFromOwnLocation: () => "/opt/orvlet/node_modules/ripgrep/index.js" }),
      "file:///opt/orvlet/node_modules/ripgrep/index.js",
    );
  }
});

test("a packaged runtime does not fall back to the bare specifier", () => {
  assert.equal(
    resolveRipgrepModule({ env: { ORVLET_RUNTIME_ENV: "production" }, resolveFromOwnLocation: unresolvable }),
    undefined,
  );
  // No marker is treated as packaged.
  assert.equal(resolveRipgrepModule({ env: {}, resolveFromOwnLocation: unresolvable }), undefined);
});

test("a development runtime keeps the bare specifier fallback", () => {
  assert.equal(
    resolveRipgrepModule({ env: { ORVLET_RUNTIME_ENV: "development" }, resolveFromOwnLocation: unresolvable }),
    "ripgrep",
  );
});

test("the real worker resolves ripgrep from its own location in this checkout", async () => {
  const resolved = resolveRipgrepModule();
  assert.ok(resolved?.startsWith("file://"), `expected a file URL, got ${resolved}`);
  // Sanity: the default path runs a real search through the resolved module.
  const result = await runBundledRipgrepWorker(["--version"], {}, { timeoutMs: 30_000 });
  assert.equal(result.code, 0);
});
