// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/networkAccessPresentation.test.ts
// The command sandbox's network allowlist ask (specs/command-sandbox.md, "Asking") reads
// "Allow network access to <host>?" with the host and the command.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import {
  describePermissionRequest,
  formatPermissionSummary,
  formatPermissionTitle,
} from "../src/lib/permissionPresentation.js";

const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
  let text = (enUS as Record<string, string>)[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
};

test("network access asks name the host and the command", () => {
  const presentation = describePermissionRequest({
    toolName: "NetworkAccess",
    input: { host: "registry.npmjs.org", port: 443, protocol: "https", command: "npm install" },
  });
  assert.equal(presentation.category, "networkAccess");
  assert.equal(formatPermissionTitle(presentation, format), "Allow network access to registry.npmjs.org?");
  assert.deepEqual(
    presentation.targets.map((target) => [target.kind, target.value]),
    [
      ["host", "registry.npmjs.org"],
      ["host", "443"],
      ["host", "https"],
      ["command", "npm install"],
    ],
  );
  assert.equal(formatPermissionSummary(presentation, format), "Connect to a host outside the network allowlist: registry.npmjs.org");
  const custom = describePermissionRequest({ toolName: "NetworkAccess", input: { host: "10.0.0.5", port: 8080 } });
  assert.deepEqual(custom.targets.map((target) => target.value), ["10.0.0.5", "8080"]);
  assert.deepEqual(presentation.targets.map((target) => target.label.id), [
    "permission.target.host",
    "permission.target.port",
    "permission.target.protocol",
    "permission.target.command",
  ]);
  for (const id of ["permission.title.networkAccess", "permission.action.networkAccess", "permission.risk.networkAccess", "permission.target.host", "permission.target.port", "permission.target.protocol"]) {
    assert.ok((enUS as Record<string, string>)[id], id);
  }
});
