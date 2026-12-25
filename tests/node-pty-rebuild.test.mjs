import assert from "node:assert/strict";
import { test } from "node:test";

import { shouldTolerateRebuildFailure } from "../packages/desktop/scripts/node-pty-rebuild.mjs";

test("node-pty rebuild failure is tolerated only on Windows", () => {
  assert.equal(shouldTolerateRebuildFailure("win32"), true);
  assert.equal(shouldTolerateRebuildFailure("darwin"), false);
  assert.equal(shouldTolerateRebuildFailure("linux"), false);
});
