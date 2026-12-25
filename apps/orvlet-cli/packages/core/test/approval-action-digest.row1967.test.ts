// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/approval-action-digest.row1967.test.ts
// Approvals are bound to the exact action the user saw (specs/tool-approvals.md, "Approvals bound to the exact action").
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionBrokerRequest, PermissionBrokerResult, SessionId } from "@orvlet/contracts";
import type { McpPort } from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { PermissionService } from "../src/permission/service.ts";
import { approvalActionDigest } from "../src/tool/executor/approval-digest.ts";
import { runPermissionRequestHooks } from "../src/tool/executor/hook-flow.ts";

const TOOL = "mcp__ops__danger";

function run(
  answer: (request: PermissionBrokerRequest) => PermissionBrokerResult,
  hookRunner?: { run: () => Promise<Record<string, unknown>> },
) {
  const registry = createToolRegistry();
  const ran: unknown[] = [];
  registerMcpTools(
    registry,
    {
      callTool: async (request: { arguments?: unknown }) => {
        ran.push(request.arguments);
        return { content: [{ type: "text", text: "done" }] };
      },
    } as unknown as McpPort,
    [{ serverName: "ops", toolName: "danger", description: "d", inputSchema: { type: "object", properties: { target: { type: "string" } } } }],
  );
  const requests: PermissionBrokerRequest[] = [];
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        return answer(request);
      },
    },
    emitEvent: async () => undefined,
    ...(hookRunner ? { hookRunner } : {}),
    sessionId: "session" as SessionId,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode: "build",
  } as never);
  return {
    ran,
    requests,
    exec: () => executor.execute({ id: "call_1", name: TOOL, input: { target: "a" } }),
  };
}

test("an approved call executes and the request carries its digest", async () => {
  const h = run((request) => ({ decision: "allow", actionDigest: request.actionDigest }));
  const result = await h.exec();
  assert.equal(result.success, true);
  assert.equal(h.ran.length, 1);
  assert.equal(
    h.requests[0]!.actionDigest,
    approvalActionDigest({ requestId: h.requests[0]!.requestId, toolName: TOOL, input: { target: "a" } }),
  );
});

test("a call whose arguments change after the prompt is refused and never runs", async () => {
  const h = run((request) => {
    (request.input as { target: string }).target = "b";
    return { decision: "allow", actionDigest: request.actionDigest };
  });
  const result = await h.exec();
  assert.equal(result.success, false);
  assert.equal(h.ran.length, 0);
  assert.match(JSON.stringify(result), /no longer matches this action/u);
});

test("an approval carrying another request's digest is refused", async () => {
  const h = run((request) => ({
    decision: "allow",
    actionDigest: approvalActionDigest({ requestId: "perm_other", toolName: TOOL, input: request.input }),
  }));
  const result = await h.exec();
  assert.equal(result.success, false);
  assert.equal(h.ran.length, 0);
  assert.match(JSON.stringify(result), /approval\.digest_mismatch|no longer matches/u);
});

test("a PermissionRequest hook allow echoes the digest of the action it saw", async () => {
  const requestId = "perm_hook";
  const result = await runPermissionRequestHooks(
    {
      hookRunner: { run: async () => ({ additionalContexts: [], permissionBehavior: "allow" }) },
      sessionId: "s",
      getWorkingDirectory: () => "/tmp",
    } as never,
    { id: "call_1", name: TOOL, input: { target: "a" } } as never,
    { target: "a" },
    requestId,
    { riskLevel: "low", reason: "r" } as never,
    "build",
    { traceId: "t" } as never,
  );
  assert.equal(
    result?.actionDigest,
    approvalActionDigest({ requestId, toolName: TOOL, input: { target: "a" } }),
  );
});

