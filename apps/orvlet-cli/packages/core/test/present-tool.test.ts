// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/present-tool.test.ts
// Parity ledger row 405 (DSH: Deliverables present + changed-files card).
import assert from "node:assert/strict";
import test from "node:test";
import { PRESENT_TOOL_NAME } from "@orvlet/contracts";
import { presentToolEntry } from "../src/tool/handlers/present.js";
import { builtInTools } from "../src/tool/handlers/index.js";

test("present tool is registered in built-in tools with correct metadata", () => {
  assert.equal(presentToolEntry.metadata.name, PRESENT_TOOL_NAME);
  assert.equal(presentToolEntry.metadata.name, "present");
  assert.equal(presentToolEntry.metadata.readOnly, true);
  assert.equal(presentToolEntry.metadata.riskLevel, "low");
  assert.equal(presentToolEntry.metadata.needsApproval, false);

  const found = builtInTools.find((t) => t.metadata.name === PRESENT_TOOL_NAME);
  assert.ok(found, "present tool must be in builtInTools");
});

test("no built-in tool reports permission grants it cannot make", () => {
  // The old request_permissions claimed grants without asking; RequestPermissions asks through the
  // approval broker (specs/request-permissions-tool.md, apps/orvlet-cli/packages/bootstrap/test/sandbox-escalation.test.ts).
  const names = builtInTools.map((t) => t.metadata.name);
  assert.equal(names.includes("request_permissions"), false);
  assert.equal(names.includes("RequestPermissions"), true);
  assert.equal(names.some((name) => name.startsWith("apple_messages")), false);
});

test("present tool handler normalizes paths relative to workspaceRoot and outputs deliverables summary", async () => {
  const context = {
    workspaceRoot: "/Users/test/workspace",
    workingDirectory: "/Users/test/workspace",
    sessionId: "sess_123" as never,
    mode: "standard" as const,
  };

  const input = {
    summary: "Completed migration of legacy settings and added unit tests.",
    deliverables: [
      {
        path: "/Users/test/workspace/src/feature.ts",
        title: "Feature Implementation",
        description: "Core logic for feature X",
        kind: "file" as const,
        action: "created" as const,
      },
      {
        path: "docs/readme.md",
        title: "Updated documentation",
        kind: "artifact" as const,
        action: "modified" as const,
      },
      {
        title: "Coverage Report",
        description: "100% test coverage achieved",
        kind: "report" as const,
      },
    ],
  };

  const result = await presentToolEntry.handler(input, context as never);
  assert.ok(result);
  const typed = result as {
    status: string;
    count: number;
    summary: string;
    deliverables: Array<{ path?: string; title: string; kind: string; action?: string }>;
  };

  assert.equal(typed.status, "presented");
  assert.equal(typed.count, 3);
  assert.equal(typed.summary, "Completed migration of legacy settings and added unit tests.");
  assert.equal(typed.deliverables[0]?.path, "src/feature.ts");
  assert.equal(typed.deliverables[0]?.action, "created");
  assert.equal(typed.deliverables[1]?.path, "docs/readme.md");
  assert.equal(typed.deliverables[1]?.action, "modified");
  assert.equal(typed.deliverables[2]?.title, "Coverage Report");
  assert.equal(typed.deliverables[2]?.path, undefined);
});

test("present tool validates input constraints schema", async () => {
  const context = {
    workspaceRoot: "/work",
    workingDirectory: "/work",
    sessionId: "sess_456" as never,
    mode: "standard" as const,
  };

  // Missing summary should throw validation error
  await assert.rejects(
    async () => {
      await presentToolEntry.handler({ deliverables: [] }, context as never);
    },
    /summary/i,
  );

  // Missing deliverables array should throw validation error
  await assert.rejects(
    async () => {
      await presentToolEntry.handler({ summary: "Done" }, context as never);
    },
    /deliverables/i,
  );
});
