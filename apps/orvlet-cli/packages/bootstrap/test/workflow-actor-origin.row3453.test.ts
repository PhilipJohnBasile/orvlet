// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-actor-origin.row3453.test.ts
// Row 3453 (specs/dec-2026-audit-council-upgrades.md, "Subagents and workflow actors keep the origin of
// the turn that started them"): a dynamic-workflow actor built by the production factory takes the
// origin of the parent turn named in its trace. An actor of a scheduled or remote turn is that kind of
// turn, so its git push is refused by the lock before anything runs or asks; an actor of a person's
// turn is interactive; an actor whose parent turn is not known fails closed to `automatic`.
import assert from "node:assert/strict";
import test from "node:test";
import { createRootTraceContext, type PermissionBrokerRequest, type SessionId } from "@orvlet/contracts";
import { PermissionService, recordTurnOriginStamp, resolveRegularTurnUnattendedOrigin, type ToolExecutor } from "@orvlet/core";
import type { TurnOrigin } from "@orvlet/shared/dec2026-audit-hardening";
import { createScriptWorkflowAgentRuntime } from "../src/app/script-workflow-child-runtime.ts";

/** Every call on the port is recorded and refused; nothing really runs. */
function recordingPort(log: string[], name: string): never {
  return new Proxy({}, {
    get(_target, property) {
      if (property === "then" || property === "resolveCommandSandbox" || property === "resolveProjectFolders") return undefined;
      return () => {
        log.push(`${name}.${String(property)}`);
        throw new Error(`${name}.${String(property)} must not be reached in this test`);
      };
    },
  }) as never;
}

function actorOf(parentStamp: { origin: TurnOrigin; automationId?: string } | undefined) {
  const requests: PermissionBrokerRequest[] = [];
  const reached: string[] = [];
  const permissionBroker = {
    requestPermission: async (request: PermissionBrokerRequest) => {
      requests.push(request);
      return { decision: "deny" as const, reason: "Denied in the test" };
    },
  };
  const parentRuntime = {
    getMode: () => "yolo",
    getPlanEnabled: () => false,
    getSessionModelSelection: () => ({ providerId: "test", modelId: "model" }),
    createChildClientPorts: () => ({ permissionBroker }),
    getSessionEventStore: () => ({ append: async (event: object) => ({ ...event, sequenceNumber: 1 }) }),
    notifyExternalChildSessionEvent: async () => {},
  };
  // The parent's turn that started the run recorded its stamp, as every turn start does.
  if (parentStamp) recordTurnOriginStamp(parentRuntime, "turn-parent", parentStamp);
  const sessionId = "sess_parent" as SessionId;
  const logger = { debug() {}, info() {}, warn() {}, error() {}, child() { return logger; } };
  const child = createScriptWorkflowAgentRuntime({
    childSessionId: "sess_dwf-actor" as SessionId,
    configOverrides: { workflowActor: { name: "builder-1" } },
    actorsFullAccess: true,
    deps: {
      appOptions: { executionPort: recordingPort(reached, "execution"), env: {} } as never,
      appVersion: "0.0.0-test",
      configResult: {
        config: {
          network: { httpProxy: undefined, noProxy: undefined, caCertFile: undefined, timeout: 1000 },
          features: { skill: false },
          skills: { enabled: false, roots: [] },
          skillOverrides: {},
        },
      } as never,
      fileSystemPort: recordingPort(reached, "fileSystem"),
      httpClientPort: recordingPort(reached, "http"),
      imageProcessorPort: {} as never,
      logger: logger as never,
      modelFactory: (() => {
        throw new Error("no model in this test");
      }) as never,
      permissionService: new PermissionService(),
      runtime: parentRuntime as never,
      runtimeConfig: {} as never,
      sessionId,
      sessionStore: new Proxy({}, { get: (_target, property) => (property === "then" ? undefined : async () => undefined) }) as never,
      storageRoot: "/tmp/orvlet-actor-origin-test",
      workingDirectory: "/tmp/orvlet-actor-origin-test/work",
    },
    request: { opts: {} } as never,
    traceContext: { ...createRootTraceContext({ sessionId }), turnId: "turn-parent" } as never,
  });
  // The origin the actor's own turn starts with (the turn start calls the same function).
  const origin = resolveRegularTurnUnattendedOrigin(child as never, {});
  const executor = (child as unknown as { executor: ToolExecutor }).executor;
  const push = () =>
    executor.execute(
      { id: `call_push_${requests.length}`, name: "Bash", input: { command: "git push origin HEAD", description: "Push" } },
      { turnOrigin: origin } as never,
    );
  return { origin, push, reached, requests };
}

for (const [origin, label] of [["routine-cron", "a scheduled turn"], ["remote-bridge", "a remote message"]] as const) {
  test(`an actor of ${label} has its origin and cannot push`, async () => {
    const actor = actorOf({ origin, ...(origin === "routine-cron" ? { automationId: "automation-nightly" } : {}) });
    assert.equal(actor.origin, origin);
    const result = await actor.push();
    assert.equal(result.success, false, "the push is refused");
    assert.match(JSON.stringify(result), /blocked shell command attempting git push/u);
    assert.deepEqual(actor.requests, [], "refused by the lock without asking");
    assert.deepEqual(actor.reached, [], "nothing ran");
  });
}

test("an actor of a person's turn is interactive", () => {
  assert.equal(actorOf({ origin: "human-interactive" }).origin, "human-interactive");
});

test("an actor whose parent turn is not known fails closed to automatic and cannot push", async () => {
  const actor = actorOf(undefined);
  assert.equal(actor.origin, "automatic");
  const result = await actor.push();
  assert.equal(result.success, false);
  assert.deepEqual(actor.reached, []);
});
