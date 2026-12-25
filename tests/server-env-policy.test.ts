// specs/recipes.md, specs/orvlet-links.md: environment variables a shared MCP server may not set.
import assert from "node:assert/strict";
import test from "node:test";
import { isForbiddenServerEnvName } from "../packages/shared/src/server-env-policy.ts";

test("names that load code, run programs or redirect package and certificate sources are refused", () => {
  for (const name of [
    "NODE_OPTIONS", "dyld_insert_libraries", "LD_PRELOAD", "npm_config_registry",
    "GIT_ASKPASS", "SSH_ASKPASS", "SUDO_ASKPASS", "GIT_EXTERNAL_DIFF", "GIT_CONFIG_PARAMETERS",
    "GIT_CONFIG_COUNT", "GIT_CONFIG_GLOBAL", "PIP_INDEX_URL", "UV_INDEX_URL", "NODE_EXTRA_CA_CERTS",
    "GIT_SSH", "EDITOR", "ORVLET_HOME",
  ]) {
    assert.equal(isForbiddenServerEnvName(name), true, name);
  }
});

test("ordinary configuration names are allowed", () => {
  for (const name of ["LOG_LEVEL", "PORT", "GITHUB_ORG", "DATABASE_NAME", "PASSWORD_LENGTH"]) {
    assert.equal(isForbiddenServerEnvName(name), false, name);
  }
});
