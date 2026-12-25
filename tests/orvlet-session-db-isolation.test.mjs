import assert from "node:assert/strict";
import { tmpdir } from "node:os";
import { join, relative, sep } from "node:path";
import { test } from "node:test";
import { parseEnvConfig } from "../apps/orvlet-cli/packages/adapters/src/config/env-config.adapter.js";
import { getSessionDbPath } from "../apps/orvlet-cli/packages/bootstrap/src/app/session-store.js";

function configResult(sessionDbPath) {
  return { config: { storage: { sessionDbPath } } };
}

function isWithin(parent, target) {
  const pathFromParent = relative(parent, target);
  return pathFromParent === "" || (!pathFromParent.startsWith(`..${sep}`) && pathFromParent !== "..");
}

test("packaged smoke CLI session database stays beneath its isolated HOME", () => {
  const isolatedHome = join(tmpdir(), "orvlet-packaged-smoke-isolated-home");
  const expectedPath = join(isolatedHome, ".orvlet", "cli", "db", "db.sqlite");
  const previousHome = process.env.HOME;

  try {
    process.env.HOME = isolatedHome;
    assert.equal(
      getSessionDbPath(configResult("~/.orvlet/cli/db/db.sqlite")),
      expectedPath,
      "the CLI's default tilde path must resolve within the smoke HOME",
    );

    const envConfig = parseEnvConfig({ ORVLET_SESSION_DB_PATH: expectedPath });
    const overriddenPath = getSessionDbPath(configResult(envConfig.storage?.sessionDbPath));
    assert.equal(overriddenPath, expectedPath);
    assert.equal(isWithin(isolatedHome, overriddenPath), true);
  } finally {
    if (previousHome === undefined) delete process.env.HOME;
    else process.env.HOME = previousHome;
  }
});
