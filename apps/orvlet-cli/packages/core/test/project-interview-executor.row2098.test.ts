import assert from "node:assert/strict";
import test from "node:test";
import { SessionEventType, type SessionId, type TurnId } from "@orvlet/contracts";
import { ProjectInterviewGuard } from "../src/project-interview/guard.ts";
import { PermissionService } from "../src/permission/service.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { skillToolEntry } from "../src/tool/handlers/skill.ts";

function harness(deny = false) {
  const guard = new ProjectInterviewGuard("turn", "/project", async () => "");
  const registry = createToolRegistry(); registry.register(skillToolEntry);
  const calls: string[] = [], events: string[] = [];
  const executor = new ToolExecutorImpl({
    registry, permissionService: new PermissionService(),
    permissionBroker: { requestPermission: async () => ({ decision: deny ? "deny" : "allow", reason: "Fixture user" }) },
    emitEvent: async event => { events.push(event.type); },
    sessionId: "session" as SessionId, turnId: "turn" as TurnId,
    workspaceRoot: "/project", workingDirectory: "/project", mode: "build",
    toolSequencePort: { admit: (call, turnId) => guard.admit(call.name, call.input, turnId) },
    skillPort: { loadSkill: async ({ name }) => {
      calls.push(name); return { metadata: { name, source: "sdk" }, content: "Fixture instructions", baseDirectory: "", truncated: false };
    } } as never,
  });
  return { guard, calls, events, call: (skill: string) => executor.execute({ id: `call-${skill}`, name: "Skill", input: { skill } }, { offeredToolNames: new Set(["Skill"]) }) };
}

test("real executor rejects interview skipping before the Skill handler runs", async () => {
  const h = harness();
  const refused = await h.call("orvlet-guide:starting-a-new-project");
  assert.equal(refused.success, false);
  assert.match(String(refused.error?.message), /required official/);
  assert.deepEqual(h.calls, []);
  assert.ok(h.events.includes(SessionEventType.ToolCallError));
  const accepted = await h.call("orvlet-guide:choosing-a-workflow");
  assert.equal(accepted.success, true, JSON.stringify(accepted.error));
  assert.deepEqual(h.calls, ["orvlet-guide:choosing-a-workflow"]);
  assert.equal(h.guard.stage, "interview");
});

test("same-step calls cannot jump stages through the common executor", async () => {
  const h = harness();
  const results = await Promise.all([h.call("orvlet-guide:choosing-a-workflow"), h.call("orvlet-guide:starting-a-new-project")]);
  assert.equal(results.filter(result => result.success).length, 1);
  assert.deepEqual(h.calls, ["orvlet-guide:choosing-a-workflow"]);
  assert.equal(h.guard.stage, "interview");
});
