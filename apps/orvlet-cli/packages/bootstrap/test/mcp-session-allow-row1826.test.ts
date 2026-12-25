// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/mcp-session-allow-row1826.test.ts
// Row 1826 (specs/approval-controls.md, "MCP tools: allow for this session"): an MCP tool approval
// offers "Always allow in this session"; after it, repeated calls to that tool run without asking
// and the grant ends with the session. The real executor, permission service and option builder.
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionBrokerRequest } from "@orvlet/contracts";
import { PermissionService } from "../../core/src/permission/service.ts";
import { executor, withLayout } from "../../core/test/support-perms2-harness.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";

function answerWith(optionId: string) {
  return (request: PermissionBrokerRequest) => {
    const options = buildProtocolPermissionOptions({
      toolName: request.toolName,
      input: request.input,
      ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
      ...(request.suggestedPermissionUpdates ? { suggestedPermissionUpdates: request.suggestedPermissionUpdates } : {}),
    });
    return v4AnswerToPermissionResponse({ optionId }, options, request.toolName);
  };
}

test("an MCP tool approval offers a session option next to the project option; other tools do not", () => {
  const mcp = buildProtocolPermissionOptions({ toolName: "mcp__notes__save", input: {} });
  assert.deepEqual(
    mcp.map((option) => option.name),
    ["Allow once", "Always allow in this project", "Always allow in this session", "Deny"],
  );
  assert.equal(mcp[2]!.optionId, "allowSession");
  const builtIn = buildProtocolPermissionOptions({ toolName: "Write", input: {} });
  assert.equal(builtIn.some((option) => option.optionId === "allowSession"), false);
  const nodeRepl = buildProtocolPermissionOptions({ toolName: "mcp__node_repl__js", input: {} });
  assert.equal(nodeRepl.some((option) => option.optionId === "allowSession"), false, "arbitrary page code is never covered");
  const noAlways = buildProtocolPermissionOptions({ toolName: "mcp__notes__save", input: {}, optionsPolicy: "no-always-allow" });
  assert.equal(noAlways.some((option) => option.optionId === "allowSession"), false);
});

test("after allow for this session, repeated calls to the same MCP tool run without asking until the session ends", async () => {
  await withLayout(async (layout) => {
    const service = new PermissionService();
    const run = executor(layout, { permissionService: service, answer: answerWith("allowSession") });
    assert.equal((await run.run("mcp__notes__save", { title: "a" })).success, true);
    assert.equal(run.requests.length, 1, "the first call asks");
    assert.equal((await run.run("mcp__notes__save", { title: "b" })).success, true);
    assert.equal((await run.run("mcp__notes__save", { title: "c" })).success, true);
    assert.equal(run.requests.length, 1, "later calls to that tool do not ask");
    assert.deepEqual(run.mcpCalls, ["notes/save", "notes/save", "notes/save"]);
    // Another tool of the same server still asks.
    const other = executor(layout, { permissionService: service, answer: () => ({ decision: "deny", reason: "no" }) });
    assert.equal((await other.run("mcp__notes__list", {})).success, true, "read-only list needs no ask");
    // A new session (a new permission service) asks again: the grant is not persisted.
    const next = executor(layout, { answer: () => ({ decision: "deny", reason: "no" }) });
    assert.equal((await next.run("mcp__notes__save", { title: "d" })).success, false);
    assert.equal(next.requests.length, 1);
    // A project deny rule still wins over the session grant.
    const denied = executor(layout, {
      permissionService: service,
      rules: { version: 1, deny: [{ toolName: "mcp__notes__save" }] },
    });
    assert.equal((await denied.run("mcp__notes__save", { title: "e" })).success, false);
  });
});

test("choosing Allow once does not remember the tool", async () => {
  await withLayout(async (layout) => {
    const run = executor(layout, { answer: answerWith("allow_once") });
    assert.equal((await run.run("mcp__notes__save", { title: "a" })).success, true);
    assert.equal((await run.run("mcp__notes__save", { title: "b" })).success, true);
    assert.equal(run.requests.length, 2);
  });
});
