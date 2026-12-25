// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/core/test/denied-action-retry-permission.test.ts
// One fresh retry of a user-denied action (specs/denied-action-retry.md) through the real permission
// flow: only the user's own Deny is recorded; the one-use retry approval answers exactly one ordinary
// prompt of exactly the recorded action, and never Plan mode, a deny rule or a special prompt.
import assert from "node:assert/strict";
import { mkdir, mkdtemp, readFile, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type {
  CollaborationMode,
  PermissionBrokerRequest,
  PermissionBrokerResult,
  PermissionRuleset,
  SessionEvent,
  SessionId,
} from "@orvlet/contracts";
import { NodeFileSystemAdapter } from "../../adapters/src/fs/index.ts";
import { PermissionService } from "../src/permission/service.ts";
import { DENIED_ACTION_RETRY_APPROVAL_REASON, DeniedActionRegistry } from "../src/permission/denied-action-retry.ts";
import { createToolRegistry } from "../src/tool/registry.ts";
import { writeToolEntry } from "../src/tool/handlers/write.ts";
import { ToolExecutorImpl } from "../src/tool/executor/impl.ts";

async function withProject(run: (project: string, outside: string) => Promise<void>): Promise<void> {
  const base = await realpath(await mkdtemp(join(tmpdir(), "orvlet-denied-retry-")));
  try {
    await mkdir(join(base, "project"), { recursive: true });
    await mkdir(join(base, "outside"), { recursive: true });
    await run(join(base, "project"), join(base, "outside"));
  } finally {
    await rm(base, { recursive: true, force: true });
  }
}

function executor(
  project: string,
  mode: CollaborationMode,
  registry: DeniedActionRegistry,
  answers: PermissionBrokerResult[],
  rules: PermissionRuleset | null = null,
) {
  const tools = createToolRegistry();
  tools.register(writeToolEntry);
  const requests: PermissionBrokerRequest[] = [];
  const events: SessionEvent[] = [];
  const instance = new ToolExecutorImpl({
    registry: tools,
    permissionService: new PermissionService(),
    permissionBroker: {
      requestPermission: async (request) => {
        requests.push(request);
        const answer = answers.shift();
        assert.ok(answer, `unexpected prompt for ${request.toolName}`);
        return answer;
      },
    },
    emitEvent: async (event: SessionEvent) => {
      events.push(event);
    },
    sessionId: "session" as SessionId,
    sessionStore: {
      getSession: async () => ({ projectID: "project" }),
      getProjectPermission: async () => rules,
      saveProjectPermission: async () => rules,
    } as never,
    fileSystemPort: new NodeFileSystemAdapter(),
    workingDirectory: project,
    workspaceRoot: project,
    externalDirectoryExemptions: { readWrite: [], readOnly: [] },
    mode,
    deniedActions: registry,
  });
  return {
    requests,
    events,
    run: (id: string, input: unknown) => instance.execute({ id, name: "Write", input } as never),
  };
}

const resolved = (events: SessionEvent[]) =>
  events.filter((event) => event.type === "permission_resolved").map((event) => event.payload as Record<string, unknown>);

async function exists(path: string): Promise<boolean> {
  return readFile(path, "utf8").then(() => true, () => false);
}

test("the user's Deny is recorded once; Stop, timeouts and unknown answers are not", async () => {
  await withProject(async (project) => {
    const registry = new DeniedActionRegistry();
    const input = { file_path: join(project, "a.txt"), content: "one\n" };
    const run = executor(project, "build", registry, [
      { decision: "deny", reason: "No", deniedByUser: true },
      { decision: "deny", reason: "Cancelled" },
    ]);
    const first = await run.run("call_user", input);
    assert.equal(first.success, false);
    assert.equal(await exists(input.file_path), false);
    const payload = resolved(run.events)[0]!;
    assert.equal(payload.deniedByUser, true);
    assert.equal(payload.retryActionDigest, registry.peek("call_user")?.actionDigest);

    await run.run("call_cancelled", input);
    assert.equal(registry.peek("call_cancelled"), undefined);
    assert.equal(resolved(run.events)[1]!.deniedByUser, undefined);
    assert.equal(resolved(run.events)[1]!.retryActionDigest, undefined);
  });
});

test("an admitted retry answers one ordinary prompt of exactly the recorded action", async () => {
  await withProject(async (project) => {
    const registry = new DeniedActionRegistry();
    const input = { file_path: join(project, "a.txt"), content: "one\n" };
    const run = executor(project, "build", registry, [
      { decision: "deny", reason: "No", deniedByUser: true },
      { decision: "deny", reason: "No" },
      { decision: "deny", reason: "No" },
    ]);
    await run.run("call_1", input);
    const admitted = registry.admit("call_1", registry.peek("call_1")!.actionDigest);
    assert.ok(admitted.ok);
    const retryId = admitted.retry.retryToolCallId;

    // A changed input under the retry id asks normally (and uses up the approval).
    const changed = await run.run(retryId, { ...input, content: "two\n" });
    assert.equal(changed.success, false);
    assert.equal(run.requests.length, 2);
    assert.equal(await exists(input.file_path), false);

    registry.record("call_2", "Write", input);
    const again = registry.admit("call_2", registry.peek("call_2")!.actionDigest);
    assert.ok(again.ok);
    const ok = await run.run(again.retry.retryToolCallId, input);
    assert.equal(ok.success, true, JSON.stringify(ok));
    assert.equal(run.requests.length, 2, "no prompt for the approved retry");
    assert.equal(await readFile(input.file_path, "utf8"), "one\n");
    assert.equal(resolved(run.events).at(-1)!.reason, DENIED_ACTION_RETRY_APPROVAL_REASON);

    // One use only: the same retry id asks again.
    await run.run(again.retry.retryToolCallId, input);
    assert.equal(run.requests.length, 3);
  });
});

test("Plan mode, deny rules and special prompts are never answered by a retry approval", async () => {
  await withProject(async (project, outside) => {
    const registry = new DeniedActionRegistry();
    const input = { file_path: join(project, "plan.txt"), content: "x\n" };
    registry.record("call_plan", "Write", input);
    const plan = registry.admit("call_plan", registry.peek("call_plan")!.actionDigest);
    assert.ok(plan.ok);
    const planRun = executor(project, "plan", registry, []);
    const refused = await planRun.run(plan.retry.retryToolCallId, input);
    assert.equal(refused.success, false);
    assert.equal(planRun.requests.length, 0);
    assert.equal(await exists(input.file_path), false);

    registry.record("call_rule", "Write", input);
    const rule = registry.admit("call_rule", registry.peek("call_rule")!.actionDigest);
    assert.ok(rule.ok);
    const ruleRun = executor(project, "build", registry, [], { version: 1, deny: [{ toolName: "Write" }] } as PermissionRuleset);
    assert.equal((await ruleRun.run(rule.retry.retryToolCallId, input)).success, false);
    assert.equal(ruleRun.requests.length, 0);
    assert.equal(await exists(input.file_path), false);

    const outsideInput = { file_path: join(outside, "b.txt"), content: "x\n" };
    registry.record("call_outside", "Write", outsideInput);
    const special = registry.admit("call_outside", registry.peek("call_outside")!.actionDigest);
    assert.ok(special.ok);
    const outsideRun = executor(project, "build", registry, [{ decision: "deny", reason: "No" }]);
    assert.equal((await outsideRun.run(special.retry.retryToolCallId, outsideInput)).success, false);
    assert.equal(outsideRun.requests.length, 1, "the folder-outside-the-project prompt is shown to the user");
    assert.equal(await exists(outsideInput.file_path), false);
  });
});
