// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/sandbox-escalation-permission-options.test.ts
// Widening the command sandbox (specs/request-permissions-tool.md; specs/command-sandbox.md, "Asking
// to run outside the sandbox") offers Allow once and Deny only: no "always" rule, no Full access.
import assert from "node:assert/strict";
import test from "node:test";
import { buildProtocolPermissionOptions, toLegacyPermissionOptionsPolicy } from "../src/permission-options.ts";

test("sandbox escalation options: Allow once and Deny only", () => {
  for (const toolName of ["RequestPermissions", "SandboxRetry"]) {
    const options = buildProtocolPermissionOptions({
      toolName,
      input: { reason: "x", writableFolders: ["/tmp/x"], networkHosts: [] },
      optionsPolicy: "sandbox-escalation",
    });
    assert.deepEqual(options.map((option) => option.name), ["Allow once", "Deny"]);
    assert.equal(options.some((option) => option.response.permissionUpdates !== undefined), false);
  }
  assert.equal(toLegacyPermissionOptionsPolicy("sandbox-escalation"), "no-always-allow");
});
