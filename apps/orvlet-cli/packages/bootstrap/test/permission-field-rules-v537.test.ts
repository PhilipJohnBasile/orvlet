// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/permission-field-rules-v537.test.ts
// Rules on input fields (specs/approval-controls.md, "Rules on input fields"; ledger row 1738): the
// Settings rules update refuses a `Tool(field:value)` rule whose field the built-in tool does not
// have, saves a valid one, and leaves Bash prefixes and MCP tools alone. The fields come from the
// built-in tools' own input schemas.
import assert from "node:assert/strict";
import test from "node:test";
import type { PermissionRuleset, ProjectId } from "@orvlet/contracts";
import {
  builtInToolInputFields,
  getProjectPermissionRulesOp,
  updateProjectPermissionRulesOp,
} from "../src/orvlet-protocol/permission-rules.ts";
import { projectIdFromDirectory } from "../src/app/paths.ts";

const WORKSPACE = { workspacePath: "/work/app", workspaceKey: "/work/app" };

function context() {
  const saved = new Map<string, PermissionRuleset>();
  const sessionStore = {
    getProjectPermission: async (projectID: ProjectId) => saved.get(projectID) ?? null,
    saveProjectPermission: async (input: { projectID: ProjectId; permission: PermissionRuleset }) => {
      saved.set(input.projectID, input.permission);
      return input.permission;
    },
  };
  return { context: { deps: { sessionStore } } as never, saved };
}

test("the built-in tools' input fields come from their schemas", () => {
  assert.ok(builtInToolInputFields("Agent")?.includes("subagent_type"));
  assert.ok(builtInToolInputFields("Read")?.includes("file_path"));
  assert.equal(builtInToolInputFields("mcp__notes__save"), undefined);
});

test("a field rule naming an unknown field is refused; a valid one is saved", async () => {
  const { context: ctx, saved } = context();
  const read = await getProjectPermissionRulesOp(ctx, { workspace: WORKSPACE });
  const refused = await updateProjectPermissionRulesOp(ctx, {
    workspace: WORKSPACE,
    expectedDigest: read.digest,
    rules: { ...read.rules, deny: [{ toolName: "Agent", ruleContent: "subagent:general*" }] },
  });
  assert.equal(refused.ok, false);
  assert.equal(refused.ok === false && refused.reason, "invalid");
  assert.match(refused.ok === false ? refused.message : "", /Agent has no input field “subagent”\. Its fields are: .*subagent_type/u);
  assert.equal(saved.size, 0, "nothing was saved");

  const accepted = await updateProjectPermissionRulesOp(ctx, {
    workspace: WORKSPACE,
    expectedDigest: read.digest,
    rules: {
      ...read.rules,
      deny: [{ toolName: "Agent", ruleContent: "subagent_type:general*", reason: "no general-purpose subagents" }],
      allow: [
        { toolName: "Bash", ruleContent: "npm:*" },
        { toolName: "mcp__notes__save", ruleContent: "title:draft*" },
      ],
    },
  });
  assert.equal(accepted.ok, true);
  const stored = saved.get(projectIdFromDirectory(WORKSPACE.workspacePath))!;
  assert.deepEqual(stored.deny, [{ toolName: "Agent", ruleContent: "subagent_type:general*", reason: "no general-purpose subagents" }]);
  assert.equal(stored.allow?.length, 2);
});

test("ACP permission facts name the subagent, the MCP server and the hints (row 1751)", async () => {
  const { permissionRequestMeta } = await import("../src/acp/permission-bridge.ts");
  const meta = permissionRequestMeta(
    {
      requestId: "perm_1",
      toolName: "mcp__notes__save",
      reason: "MCP tools ask",
      riskLevel: "medium",
      optionsPolicy: "no-always-allow",
      suggestedPermissionUpdates: [],
      origin: { kind: "subagent", agentId: "a1", agentType: "general-purpose", childSessionId: "sess_c", parentSessionId: "sess_p", description: "background" },
    } as never,
    [{ optionId: "once", kind: "allow_once", name: "Allow once" } as never, { optionId: "deny", kind: "deny", name: "Deny" } as never],
  ) as Record<string, any>;
  assert.equal(meta.requestId, "perm_1");
  assert.equal(meta.mcpServer, "notes");
  assert.deepEqual(meta.subagent, { agentId: "a1", agentType: "general-purpose", description: "background", childSessionId: "sess_c" });
  assert.deepEqual(meta.hints, { declineByDefault: false, allowAlways: false, editableInput: true });
});
