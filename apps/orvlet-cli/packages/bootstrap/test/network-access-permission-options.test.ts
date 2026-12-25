// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/network-access-permission-options.test.ts
// The command sandbox's network allowlist ask (specs/command-sandbox.md, "Asking") offers Allow
// once, "Always allow <host> in this project" storing exactly that host, and Deny.
import assert from "node:assert/strict";
import test from "node:test";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";

test("network access options: once, always for the exact host, deny", () => {
  const suggested = [
    { type: "addRules" as const, behavior: "allow" as const, rules: [{ toolName: "NetworkAccess", ruleContent: "registry.npmjs.org" }] },
  ];
  const options = buildProtocolPermissionOptions({
    toolName: "NetworkAccess",
    input: { host: "registry.npmjs.org", port: 443, command: "npm install" },
    optionsPolicy: "network-access",
    suggestedPermissionUpdates: suggested,
  });
  assert.deepEqual(
    options.map((option) => option.name),
    ["Allow once", "Allow registry.npmjs.org for this session", "Always allow registry.npmjs.org in this project", "Deny"],
  );
  const always = options[2]!;
  assert.equal(always.response.decision, "allow");
  assert.deepEqual(always.response.permissionUpdates, suggested);
});

test("the session option grants exactly this host in memory and the broker maps it to a session grant (row 1817)", async () => {
  const { v4AnswerToPermissionResponse } = await import("../src/orvlet-protocol/interaction-broker.ts");
  const suggested = [
    { type: "addRules" as const, behavior: "allow" as const, rules: [{ toolName: "NetworkAccess", ruleContent: "api.example.com" }] },
  ];
  const options = buildProtocolPermissionOptions({
    toolName: "NetworkAccess",
    input: { host: "api.example.com", port: 8443, protocol: "https", command: "curl" },
    optionsPolicy: "network-access",
    suggestedPermissionUpdates: suggested,
  });
  const session = options.find((option) => option.optionId === "allowNetworkSession")!;
  assert.equal(session.name, "Allow api.example.com for this session");
  const response = v4AnswerToPermissionResponse({ optionId: "allowNetworkSession" }, options, "NetworkAccess");
  assert.equal(response.decision, "allow");
  assert.deepEqual(response.sessionPermissionUpdates, suggested);
  assert.equal("permissionUpdates" in response && response.permissionUpdates !== undefined, false, "never stored in the project");
});
