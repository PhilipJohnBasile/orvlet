// Run with: pnpm exec tsx --test tests/deny-read-rules.test.ts
// Deny-read rules (specs/command-sandbox.md, "Deny-read rules"; ledger row 1739): entry validation,
// the policy and profile schema, glob compilation and matching, the Seatbelt rules, and a profile
// that adds entries without removing the project's.
import assert from "node:assert/strict";
import test from "node:test";
import { commandSandboxPolicySchema, permissionProfileSchema } from "../packages/shared/src/command-sandbox.ts";
import {
  compileDenyReadRules,
  denyReadEntryProblem,
  denyReadSeatbeltRules,
  matchDenyReadRules,
} from "../packages/shared/src/deny-read-rules.ts";
import { permissionProfilePolicy } from "../packages/shared/src/permission-profiles.ts";

test("entries: absolute paths, ~/ paths and project globs; .. and ~user are refused", () => {
  assert.equal(denyReadEntryProblem("/etc/hosts"), undefined);
  assert.equal(denyReadEntryProblem("~/.ssh"), undefined);
  assert.equal(denyReadEntryProblem("**/*.env"), undefined);
  assert.match(denyReadEntryProblem("../secrets") ?? "", /must not contain \.\./u);
  assert.match(denyReadEntryProblem("~root/.ssh") ?? "", /~\//u);
  assert.match(denyReadEntryProblem("  ") ?? "", /empty/u);
  assert.equal(commandSandboxPolicySchema.safeParse({ mode: "workspace-write", denyRead: ["**/*.env"] }).success, true);
  assert.equal(commandSandboxPolicySchema.safeParse({ mode: "workspace-write", denyRead: ["../x"] }).success, false);
  assert.equal(
    permissionProfileSchema.safeParse({ name: "No secrets", mode: "workspace-write", denyRead: ["~/.aws"] }).success,
    true,
  );
});

test("globs anchor at each project folder; exact paths cover everything below them", () => {
  const rules = compileDenyReadRules(["**/*.env", "secrets/**", "~/.ssh", "/etc/hosts"], {
    workspaceRoots: ["/repo", "/other"],
    homeDir: "/Users/me",
  });
  assert.equal(matchDenyReadRules(rules, "/repo/.env"), "**/*.env");
  assert.equal(matchDenyReadRules(rules, "/repo/config/prod.env"), "**/*.env");
  assert.equal(matchDenyReadRules(rules, "/other/a/b/c.env"), "**/*.env");
  assert.equal(matchDenyReadRules(rules, "/repo/secrets"), "secrets/**");
  assert.equal(matchDenyReadRules(rules, "/repo/secrets/deep/key.txt"), "secrets/**");
  assert.equal(matchDenyReadRules(rules, "/Users/me/.ssh/id_ed25519"), "~/.ssh");
  assert.equal(matchDenyReadRules(rules, "/etc/hosts"), "/etc/hosts");
  assert.equal(matchDenyReadRules(rules, "/repo/src/../.env"), "**/*.env");
  assert.equal(matchDenyReadRules(rules, "/repo/env.ts"), undefined);
  assert.equal(matchDenyReadRules(rules, "/elsewhere/.env"), undefined);
  assert.equal(matchDenyReadRules(rules, "/Users/me/.sshx"), undefined);
  assert.equal(matchDenyReadRules(rules, "/etc/hosts.allow"), undefined);
});

test("Seatbelt rules deny file reads of the paths and patterns", () => {
  const rules = compileDenyReadRules(["**/*.env", "/tmp/a \"b"], { workspaceRoots: ["/repo"], homeDir: "/h" });
  const [rule] = denyReadSeatbeltRules(rules);
  assert.ok(rule?.startsWith("(deny file-read* "));
  assert.match(rule!, /\(subpath "\/tmp\/a \\"b"\)/u);
  assert.match(rule!, /\(regex #"\^\/repo/u);
  assert.deepEqual(denyReadSeatbeltRules({ paths: [], patterns: [], origins: {} }), []);
});

test("a profile adds deny-read entries and keeps the project's approval controls", () => {
  const policy = permissionProfilePolicy(
    "workspace",
    { name: "Workspace", mode: "workspace-write", network: "off", autoApprove: true, denyRead: ["~/.aws"] },
    { denyRead: ["**/*.env"], outsideReads: "block", deletions: "mode", autoReject: ["mcp"] },
  );
  assert.deepEqual(policy.denyRead, ["**/*.env", "~/.aws"]);
  assert.equal(policy.outsideReads, "block");
  assert.equal(policy.deletions, "mode");
  assert.deepEqual(policy.autoReject, ["mcp"]);
});
