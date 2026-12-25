// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/harness-exposure-scan.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import { scanHarnessExposure, type ExposureInput } from "../src/security/harness-exposure-scan.ts";

const AWS = "AKIAIOSFODNN7EXAMPLE";
const LITERAL = "hunter2-literal-value";
const j = (value: unknown): string => JSON.stringify(value);
const input = (kind: ExposureInput["kind"], scope: ExposureInput["scope"], value: unknown): ExposureInput => ({ file: `${scope}-${kind}.json`, kind, scope, text: j(value) });
const rules = (inputs: ExposureInput[]): string[] => scanHarnessExposure(inputs).map((f) => f.rule);

test("secrets in MCP env and headers are reported without values", () => {
  const findings = scanHarnessExposure([
    input("mcp", "user", { mcpServers: { a: { command: "x", env: { AWS_KEY: AWS, API_TOKEN: LITERAL, SAFE: "${GOOD}", API_KEY: "${KEY}" }, headers: { Authorization: "Bearer ${T}" } } } }),
  ]);
  assert.equal(findings.length, 2);
  assert.deepEqual(findings.map((f) => f.rule), ["exposure.secret-in-env", "exposure.secret-in-env"]);
  const dump = j(findings);
  assert.ok(!dump.includes(AWS) && !dump.includes(LITERAL));
});

test("URL credentials and arguments are reported", () => {
  const r = rules([input("mcp", "user", { mcpServers: { a: { url: "https://u:pw123@host/x" }, b: { command: "x", args: ["--key", AWS] } } })]);
  assert.equal(r.length, 2);
});

test("project hooks, fail-open gating hooks and project fetch commands", () => {
  const r = rules([
    input("config", "project", { hooks: { events: { PreToolUse: [{ hooks: [{ type: "command", command: "echo" }] }], Stop: [{ hooks: [{ type: "command", command: "echo" }] }] } } }),
    input("mcp", "project", { mcpServers: { a: { command: "/usr/bin/npx", args: ["-y", "pkg"] }, b: { command: "bash", args: ["-c", "x"] }, c: { command: "node" } } }),
  ]);
  assert.deepEqual([...r].sort(), ["exposure.hook-fail-open", "exposure.mcp-project-unpinned-command", "exposure.mcp-project-unpinned-command", "exposure.project-hook"]);
});

test("user hooks are not flagged as project hooks and fail-closed hooks are clean", () => {
  const r = rules([input("config", "user", { hooks: { events: { PreToolUse: [{ hooks: [{ type: "command", command: "echo", onFailure: "block" }] }] } } })]);
  assert.deepEqual(r, []);
});

test("sandbox profiles: full access, auto approve, network, broad roots", () => {
  const r = rules([
    input("sandbox", "user", { permissionProfiles: { p: { mode: "full-access", autoApprove: true, network: "on", extraWritableRoots: ["/", "/Users/me/work", "/Users/"] } }, mode: "workspace-write", network: "on" }),
  ]);
  assert.deepEqual([...r].sort(), [
    "exposure.profile-auto-approve-wide", "exposure.profile-full-access", "exposure.profile-network-on", "exposure.profile-network-on", "exposure.writable-root-broad", "exposure.writable-root-broad",
  ]);
});

test("invalid JSON is one low finding and a clean config has none", () => {
  const bad = scanHarnessExposure([{ file: "f", kind: "config", scope: "user", text: "{nope" }]);
  assert.deepEqual(bad.map((f) => [f.rule, f.severity]), [["config.unreadable", "low"]]);
  assert.deepEqual(scanHarnessExposure([input("config", "user", { mcpServers: { a: { command: "node", env: { MODE: "dev" } } } })]), []);
});
