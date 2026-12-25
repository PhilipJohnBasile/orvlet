// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/malformed-tool-input-row2398.test.ts
// Row 2398 (specs/tool-input-repair.md): a call whose JSON arguments an adapter could not repair is refused with the
// adapter's message and the tool never runs, even for a tool whose arguments are all optional.
import assert from "node:assert/strict";
import test from "node:test";
import { MALFORMED_TOOL_INPUT_KEY, type McpPort, type SessionId } from "@orvlet/contracts";
import { registerMcpTools } from "../src/mcp/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";

function harness() {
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
    [{ serverName: "ops", toolName: "optional", description: "d", inputSchema: { type: "object", properties: { note: { type: "string" } } } }],
  );
  const executor = new ToolExecutorImpl({
    registry,
    permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: "allow" }) },
    emitEvent: async () => undefined,
    sessionId: "session" as SessionId,
    workingDirectory: "/tmp",
    workspaceRoot: "/tmp",
    mode: "build",
  } as never);
  return { ran, run: (input: unknown) => executor.execute({ id: "call_1", name: "mcp__ops__optional", input } as never) };
}

test("a marked malformed call returns its message and the tool is not run", async () => {
  const h = harness();
  const message = "The arguments for mcp__ops__optional were not valid JSON. The tool was not run.";
  const result = await h.run({ [MALFORMED_TOOL_INPUT_KEY]: message });
  assert.equal(result.success, false);
  assert.match(JSON.stringify(result), /The tool was not run/u);
  assert.equal(h.ran.length, 0);
});

test("a normal call, and one with empty arguments, still run", async () => {
  const h = harness();
  assert.equal((await h.run({ note: "x" })).success, true);
  assert.equal((await h.run({})).success, true);
  assert.equal(h.ran.length, 2);
});
