// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/official-plugin-host-entrypoint.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import {
  isPluginHostEntrypoint,
  officialPluginHostPrefixArgs,
} from "../src/app/official-plugin-runtime.ts";

test("the plugin host re-executes the Orvlet CLI entrypoint", () => {
  assert.equal(isPluginHostEntrypoint("/app/dist/cli.js", [], {}), true);
  assert.equal(isPluginHostEntrypoint("/app/src/index.ts", ["--import", "tsx"], {}), true);
});

test("a test file is never re-executed as the plugin host", () => {
  assert.equal(isPluginHostEntrypoint("/repo/test/acp-server.test.ts", [], {}), false);
  assert.equal(isPluginHostEntrypoint("/repo/test/a.spec.mjs", [], {}), false);
  assert.equal(isPluginHostEntrypoint("/app/dist/cli.js", ["--test-concurrency=0"], {}), false);
  assert.equal(isPluginHostEntrypoint("/app/dist/cli.js", ["--test"], {}), false);
  assert.equal(isPluginHostEntrypoint("/app/dist/cli.js", [], { NODE_TEST_CONTEXT: "child-v8" }), false);
});

test("inside this test process no plugin host command is produced", () => {
  assert.equal(officialPluginHostPrefixArgs(), undefined);
});
