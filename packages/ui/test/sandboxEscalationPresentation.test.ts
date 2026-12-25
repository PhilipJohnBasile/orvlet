// Run with: pnpm exec tsx --tsconfig packages/ui/tsconfig.json --test packages/ui/test/sandboxEscalationPresentation.test.ts
// Sandbox escalation asks (specs/request-permissions-tool.md; specs/command-sandbox.md) read as
// plain questions with the folders, hosts, command and blocked line as subjects.
import assert from "node:assert/strict";
import test from "node:test";
import enUS from "../src/i18n/locales/en-US.js";
import { describePermissionRequest, formatPermissionTitle } from "../src/lib/permissionPresentation.js";

const format = (descriptor: { id: string }, values?: Record<string, string | number>) => {
  let text = (enUS as Record<string, string>)[descriptor.id] ?? descriptor.id;
  for (const [key, value] of Object.entries(values ?? {})) text = text.replaceAll(`{${key}}`, String(value));
  return text;
};

test("RequestPermissions names every folder and host and shows the reason", () => {
  const presentation = describePermissionRequest({
    toolName: "RequestPermissions",
    input: { reason: "The build writes to dist.", writableFolders: ["/work/dist"], networkHosts: ["registry.npmjs.org"] },
  });
  assert.equal(presentation.category, "sandboxEscalation");
  assert.equal(formatPermissionTitle(presentation, format), "Give sandboxed commands more access for this turn?");
  assert.equal(presentation.stepDescription, "The build writes to dist.");
  assert.deepEqual(
    presentation.targets.map((target) => [target.kind, target.value]),
    [
      ["file", "/work/dist"],
      ["host", "registry.npmjs.org"],
    ],
  );
});

test("SandboxRetry names the command and the blocked line", () => {
  const presentation = describePermissionRequest({
    toolName: "SandboxRetry",
    input: { command: "npm install", blocked: "EPERM: operation not permitted", mode: "workspace-write" },
  });
  assert.equal(formatPermissionTitle(presentation, format), "Run this command again without the sandbox?");
  assert.deepEqual(
    presentation.targets.map((target) => [target.kind, target.value]),
    [
      ["command", "npm install"],
      ["text", "EPERM: operation not permitted"],
    ],
  );
});
