import assert from "node:assert/strict";
import test from "node:test";
import {
  buildExternalAgentCatalog,
  customAgentToCatalogEntry,
  customExternalAgentSchema,
} from "../src/external-agents.js";

const base = { version: 1 as const, id: "my-agent", title: "My agent", command: "/usr/local/bin/my-agent", args: [], env: [] };

test("row 3104: a custom entry keeps its own accent colour through the catalog", () => {
  const parsed = customExternalAgentSchema.parse({ ...base, accent: "#7C3AED" });
  assert.equal(parsed.accent, "#7C3AED");
  assert.equal(customAgentToCatalogEntry(parsed).accent, "#7C3AED");
  assert.equal(buildExternalAgentCatalog([parsed]).find((entry) => entry.id === "my-agent")?.accent, "#7C3AED");
});

test("row 3104: an accent that is not #rrggbb is refused instead of shown", () => {
  for (const accent of ["purple", "#12345", "#1234567", "rgb(1,2,3)"]) {
    assert.equal(customExternalAgentSchema.safeParse({ ...base, accent }).success, false, accent);
  }
});

test("row 3104: the turned-off switch, per-instance environment values and a home survive the catalog", () => {
  const parsed = customExternalAgentSchema.parse({
    version: 1,
    id: "claude-work",
    title: "Claude Work",
    instanceOf: "claude-code",
    args: [],
    env: [],
    disabled: true,
    accent: "#0f766e",
    envValues: { WORK_MODE: "focused" },
    sensitiveEnv: ["WORK_TOKEN"],
    environment: { CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" },
  });
  const entry = buildExternalAgentCatalog([parsed]).find((candidate) => candidate.id === "claude-work");
  assert.equal(entry?.disabled, true);
  assert.equal(entry?.accent, "#0f766e");
  assert.deepEqual(entry?.envValues, { WORK_MODE: "focused" });
  assert.deepEqual(entry?.sensitiveEnv, ["WORK_TOKEN"]);
  assert.deepEqual(entry?.environment, { CLAUDE_CONFIG_DIR: "/Users/me/.claude-work" });
});
