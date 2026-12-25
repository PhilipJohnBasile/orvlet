// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/computer-use-dispatch-approvals-row1936.test.ts
// Row 1936 (specs/remote-control.md, "Starting tasks from a paired device"): Computer Use app
// approvals in a session started from the phone expire after 30 minutes and ask again. The real
// executor, permission service (with a fake clock), option builder and broker answer mapping.
import assert from "node:assert/strict";
// Loaded first like the other v4 handler tests: the command modules import each other.
import "../src/orvlet-protocol-entrypoint.ts";
import test from "node:test";
import type { ComputerUsePort, PermissionBrokerRequest } from "@orvlet/contracts";
import { COMPUTER_USE_DISPATCH_APPROVAL_MINUTES } from "@orvlet/shared";
import { PermissionService } from "../../core/src/permission/service.ts";
import { createComputerUseToolEntries } from "../../core/src/tool/handlers/computer-use.ts";
import { executor, withLayout } from "../../core/test/support-perms2-harness.ts";
import { v4AnswerToPermissionResponse } from "../src/orvlet-protocol/interaction-broker.ts";
import { buildProtocolPermissionOptions } from "../src/permission-options.ts";
import { createSessionCommandPayloadSchema } from "../../../../../packages/shared/src/orvlet-protocol-v4/create-session-command.ts";
import { orvletSessionCreateParamsSchema } from "@orvlet/shared";
import type { CommandEnvelope } from "@orvlet/shared/orvlet-protocol-v4";
import { sessionMgmtHandlers } from "../src/orvlet-protocol-v4/commands/handlers/session-mgmt.ts";
import type { V4CommandCoreHost } from "../src/orvlet-protocol-v4/commands/types.ts";

const MINUTE = 60_000;
const port: ComputerUsePort = { execute: async () => ({ ok: true, result: { ok: true } }) };

function answerWith(prefer: (names: string[]) => string) {
  return (request: PermissionBrokerRequest) => {
    const options = buildProtocolPermissionOptions({
      toolName: request.toolName,
      input: request.input,
      ...(request.optionsPolicy ? { optionsPolicy: request.optionsPolicy } : {}),
      ...(request.suggestedPermissionUpdates ? { suggestedPermissionUpdates: request.suggestedPermissionUpdates } : {}),
    });
    const chosen = options.find((option) => option.name === prefer(options.map((entry) => entry.name)))!;
    return v4AnswerToPermissionResponse({ optionId: chosen.optionId }, options, request.toolName);
  };
}

function harness(layout: Parameters<typeof executor>[0], clock: { now: number }, startedFromDispatch: boolean) {
  const permissionService = new PermissionService(undefined, () => clock.now);
  return executor(layout, {
    permissionService,
    startedFromDispatch,
    computerUsePort: port,
    extraEntries: createComputerUseToolEntries({ allowedApps: [], deniedApps: [] }),
    answer: answerWith((names) => names.find((name) => name.endsWith("for 30 minutes")) ?? names.find((name) => /for this project|Always allow/u.test(name)) ?? "Allow once"),
  });
}

const click = (app: string) => ({ app, x: 1, y: 1 });

test("a phone-started session offers 30 minutes instead of a project rule", async () => {
  await withLayout(async (layout) => {
    const run = harness(layout, { now: 1_000_000 }, true);
    await run.run("computer_use_click", click("TextEdit"));
    assert.equal(run.requests.length, 1);
    assert.equal(run.requests[0]!.optionsPolicy, "timed-session-allow");
    const names = buildProtocolPermissionOptions({
      toolName: "computer_use_click",
      input: click("TextEdit"),
      optionsPolicy: "timed-session-allow",
      suggestedPermissionUpdates: run.requests[0]!.suggestedPermissionUpdates,
    }).map((option) => option.name);
    assert.deepEqual(names, ["Allow once", "Allow TextEdit for 30 minutes", "Deny"]);
    assert.equal(COMPUTER_USE_DISPATCH_APPROVAL_MINUTES, 30);
  });
});

test("the approval holds for 30 minutes for that app only, then the app asks again", async () => {
  await withLayout(async (layout) => {
    const clock = { now: 1_000_000 };
    const run = harness(layout, clock, true);
    assert.equal((await run.run("computer_use_click", click("TextEdit"))).success, true);
    assert.equal(run.requests.length, 1, "asked the first time");
    clock.now += 29 * MINUTE;
    assert.equal((await run.run("computer_use_click", click("TextEdit"))).success, true);
    assert.equal((await run.run("computer_use_type_text", { app: "TextEdit", text: "hi" })).success, true, "any action on the same app");
    assert.equal(run.requests.length, 1, "no new question within 30 minutes");
    await run.run("computer_use_click", click("Notes"));
    assert.equal(run.requests.length, 2, "another app still asks");
    clock.now += 2 * MINUTE; // 31 minutes after the TextEdit approval
    await run.run("computer_use_click", click("TextEdit"));
    assert.equal(run.requests.length, 3, "the approval expired and the app asks again");
    assert.equal(run.requests[2]!.optionsPolicy, "timed-session-allow");
  });
});

test("the grant is in memory only: no project rule is saved, and a new session starts empty", async () => {
  await withLayout(async (layout) => {
    const clock = { now: 1_000_000 };
    const run = harness(layout, clock, true);
    await run.run("computer_use_click", click("TextEdit"));
    assert.equal(run.projectRules(), null, "nothing was written to the project's rules");
    const fresh = harness(layout, clock, true);
    await fresh.run("computer_use_click", click("TextEdit"));
    assert.equal(fresh.requests.length, 1, "another session asks");
  });
});

test("a session not started from the phone keeps its project option and no timed policy", async () => {
  await withLayout(async (layout) => {
    const run = harness(layout, { now: 1_000_000 }, false);
    await run.run("computer_use_click", click("TextEdit"));
    assert.equal(run.requests[0]!.optionsPolicy, undefined);
    const names = buildProtocolPermissionOptions({ toolName: "computer_use_click", input: click("TextEdit") }).map((option) => option.name);
    assert.ok(names.includes("Always allow in this project"));
  });
});

// ── The flag travels from the phone-started createSession to the agent session ──


test("the createSession payload, the handler and the session params carry startedFromDispatch", async () => {
  assert.equal(createSessionCommandPayloadSchema.parse({ workspaceId: "/p", startedFromDispatch: true }).startedFromDispatch, true);
  assert.equal(createSessionCommandPayloadSchema.safeParse({ workspaceId: "/p", startedFromDispatch: false }).success, false);
  assert.equal(createSessionCommandPayloadSchema.parse({ workspaceId: "/p" }).startedFromDispatch, undefined);
  assert.equal(
    orvletSessionCreateParamsSchema.parse({ workspace: { workspaceKey: "/p", workspacePath: "/p" }, startedFromDispatch: true }).startedFromDispatch,
    true,
  );
  const received: unknown[] = [];
  const record = { app: { sessionId: "s1" }, persistence: "deferred", traceContext: {}, workspace: { workspacePath: "/p" } };
  const host = {
    getRecord: () => record,
    createSessionRecord: async (params: unknown) => {
      received.push(params);
      return { sessionId: "s1" };
    },
  } as unknown as V4CommandCoreHost;
  const envelope = (payload: object) =>
    ({ commandId: "c1", clientId: "x", sessionId: null, type: "createSession", issuedAt: Date.now(), payload }) as unknown as CommandEnvelope;
  await sessionMgmtHandlers.createSession(host, envelope({ workspaceId: "/p", startedFromDispatch: true }));
  await sessionMgmtHandlers.createSession(host, envelope({ workspaceId: "/p" }));
  assert.equal((received[0] as { startedFromDispatch?: boolean }).startedFromDispatch, true);
  assert.equal("startedFromDispatch" in (received[1] as object), false, "an ordinary session is not marked");
});
