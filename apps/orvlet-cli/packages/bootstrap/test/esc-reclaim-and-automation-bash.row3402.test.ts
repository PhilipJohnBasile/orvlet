// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Row #3402 (OpenCode v2.4.2): CLI v4 Esc-to-reclaim unstarted turn + automation Bash hard-stop policy.
import assert from "node:assert/strict";
import { test } from "node:test";
import { RewindStrategy } from "@orvlet/contracts";
import {
  commandPayloadSchemas,
  commandResultSchema,
  type CommandEnvelope,
} from "@orvlet/shared/orvlet-protocol-v4";
import { isBashAutoBackgroundEligible } from "../../core/src/tool/handlers/bash-background-policy.js";
import { sessionFlowHandlers } from "../src/orvlet-protocol-v4/commands/handlers/session-flow.js";
import { createV4CoreRowActionMethods } from "../src/orvlet-protocol/v4-bridge-core-row-actions.js";
import type { V4CommandCoreHost, V4SessionRecordView } from "../src/orvlet-protocol-v4/commands/types.js";

test("row 3402 clause 1: v4 stop schema and handler reclaim an unstarted turn with text and attachments only when requested", async () => {
  const parsedStop = commandPayloadSchemas.stop.parse({
    expectedForegroundExecutionId: "exec-1",
    reclaimIfUnstarted: true,
  });
  assert.equal(parsedStop.reclaimIfUnstarted, true);

  const parsedResult = commandResultSchema.parse({
    type: "stopReclaimed",
    reclaimedTurnId: "turn-1",
    inputKind: "sendText",
    text: "Fix the failing spec",
    attachments: [{ ref: "att_1", fileName: "shot.png", mime: "image/png", bytes: 42 }],
  });
  assert.equal(parsedResult.type, "stopReclaimed");

  const rewoundTargets: string[] = [];
  const mutations: string[] = [];
  let activeExec: string | undefined = "exec-1";
  const abortController = new AbortController();

  const makeRecord = (): V4SessionRecordView => {
    const rec = {
      app: {
        sessionId: "sess-1",
        readTarget: async () => null,
        setQueueAutoDrain: async () => undefined,
        runtime: {
          getActiveForegroundExecutionId: () => activeExec,
          stopActiveForegroundExecution: () => {
            activeExec = undefined;
            rec.activeAbortController = undefined;
            return { kind: "stopped" as const, foregroundExecutionId: "exec-1", turnId: "turn-1" };
          },
          rewindConversationToMessage: async ({ targetMessageId }: { targetMessageId: string }) => {
            rewoundTargets.push(targetMessageId);
            return { strategy: RewindStrategy.ActiveChain, keptMessageCount: 0 };
          },
        },
      },
      traceContext: { traceId: "trace-1" },
      workspace: { workspacePath: "/tmp/ws" },
      persistence: "immediate" as const,
      activeAbortController: abortController,
    } as unknown as V4SessionRecordView;
    return rec;
  };

  // 1a. Esc with empty composer + zero assistant activity -> rewinds and returns exact text + attachment.
  const record1 = makeRecord();
  const host1: V4CommandCoreHost = {
    getRecord: () => record1,
    afterLegacyStateMutation: async (_r, reason) => { mutations.push(reason); },
    resolveUnstartedTurnForReclaim: async (_sid, expectedTurnId) => {
      assert.equal(expectedTurnId, "turn-1");
      return {
        transcriptMessageId: "msg-u1",
        turnId: "turn-1",
        inputKind: "sendText",
        text: "Fix the failing spec",
        attachments: [{ ref: "att_1", fileName: "shot.png", mime: "image/png", bytes: 42 }],
      };
    },
  };
  const reclaimed = await sessionFlowHandlers.stop(host1, {
    type: "stop",
    commandId: "cmd-1",
    clientId: "client-1",
    sessionId: "sess-1",
    payload: { expectedForegroundExecutionId: "exec-1", reclaimIfUnstarted: true },
  } as unknown as CommandEnvelope);
  assert.deepEqual(reclaimed, {
    type: "stopReclaimed",
    reclaimedTurnId: "turn-1",
    inputKind: "sendText",
    text: "Fix the failing spec",
    attachments: [{ ref: "att_1", fileName: "shot.png", mime: "image/png", bytes: 42 }],
  });
  assert.deepEqual(rewoundTargets, ["msg-u1"]);
  assert.deepEqual(mutations, ["session_rewound"]);

  // 1b. Clicking Stop (no reclaimIfUnstarted) -> stops without reclaiming or rewinding.
  activeExec = "exec-2";
  const record2 = makeRecord();
  let resolveCalled = false;
  const host2: V4CommandCoreHost = {
    getRecord: () => record2,
    resolveUnstartedTurnForReclaim: async () => { resolveCalled = true; return null; },
  };
  const stoppedOnly = await sessionFlowHandlers.stop(host2, {
    type: "stop",
    commandId: "cmd-2",
    clientId: "client-1",
    sessionId: "sess-1",
    payload: { expectedForegroundExecutionId: "exec-2" },
  } as unknown as CommandEnvelope);
  assert.equal(stoppedOnly, undefined);
  assert.equal(resolveCalled, false);
  assert.equal(rewoundTargets.length, 1);

  // 1c. Assistant already emitted tokens/tools -> resolveUnstartedTurnForReclaim returns null -> normal stop.
  activeExec = "exec-3";
  const record3 = makeRecord();
  const host3: V4CommandCoreHost = {
    getRecord: () => record3,
    resolveUnstartedTurnForReclaim: async () => null,
  };
  const notReclaimed = await sessionFlowHandlers.stop(host3, {
    type: "stop",
    commandId: "cmd-3",
    clientId: "client-1",
    sessionId: "sess-1",
    payload: { expectedForegroundExecutionId: "exec-3", reclaimIfUnstarted: true },
  } as unknown as CommandEnvelope);
  assert.equal(notReclaimed, undefined);
  assert.equal(rewoundTargets.length, 1);
});

test("row 3402 clause 1: resolveUnstartedTurnForReclaim enforces zero assistant tokens/tools across sessionStore and projection", async () => {
  const userMessage = {
    info: { id: "m-u1", role: "user", anchor: { turnId: "t-1" } },
    parts: [{ type: "text", text: "Explain the build error" }],
  };
  let storedMessages: unknown[] = [userMessage];
  let projectedHasAssistant = false;
  const methods = createV4CoreRowActionMethods({
    context: {
      deps: {
        sessionStore: {
          getSession: async () => ({ id: "s-1" }),
          messages: async () => storedMessages,
        },
      },
      sessions: new Map(),
      v4Gateway: {
        getProjectedTurnReclaimState: (_sid: string, turnId: string) =>
          turnId === "t-1"
            ? {
                hasAssistantActivity: projectedHasAssistant,
                text: "Explain the build error",
                attachments: [{ ref: "att_img", fileName: "err.png", mime: "image/png", bytes: 128 }],
              }
            : null,
      },
    },
  } as never);

  const ok = await methods.resolveUnstartedTurnForReclaim!("s-1", "t-1");
  assert.deepEqual(ok, {
    transcriptMessageId: "m-u1",
    turnId: "t-1",
    inputKind: "sendText",
    text: "Explain the build error",
    attachments: [{ ref: "att_img", fileName: "err.png", mime: "image/png", bytes: 128 }],
  });

  // Mismatched turn id -> refused.
  assert.equal(await methods.resolveUnstartedTurnForReclaim!("s-1", "t-other"), null);

  // Assistant token persisted in sessionStore -> refused.
  storedMessages = [
    userMessage,
    { info: { id: "m-a1", role: "assistant", parentID: "m-u1" }, parts: [{ type: "text", text: "Sure" }] },
  ];
  assert.equal(await methods.resolveUnstartedTurnForReclaim!("s-1", "t-1"), null);

  // Tool call persisted in sessionStore -> refused.
  storedMessages = [
    userMessage,
    { info: { id: "m-a2", role: "assistant", parentID: "m-u1" }, parts: [{ type: "tool", tool: "Read" }] },
  ];
  assert.equal(await methods.resolveUnstartedTurnForReclaim!("s-1", "t-1"), null);

  // Streaming assistant activity visible in projection even before store write -> refused.
  storedMessages = [userMessage];
  projectedHasAssistant = true;
  assert.equal(await methods.resolveUnstartedTurnForReclaim!("s-1", "t-1"), null);
});

test("row 3402 clause 1: the projection lookup uses the persisted user message id, so attachments and streaming activity are visible", async () => {
  const userMessage = {
    info: { id: "m-u2", role: "user", anchor: { turnId: "turn-7" } },
    parts: [{ type: "text", text: "Reclaim me with the screenshot" }],
  };
  const asked: string[] = [];
  let projectedHasAssistant = false;
  const methods = createV4CoreRowActionMethods({
    context: {
      deps: {
        sessionStore: {
          getSession: async () => ({ id: "s-1" }),
          messages: async () => [userMessage],
        },
      },
      sessions: new Map(),
      v4Gateway: {
        getProjectedTurnReclaimState: (_sid: string, turnId: string) => {
          asked.push(turnId);
          return turnId === "m-u2"
            ? {
                hasAssistantActivity: projectedHasAssistant,
                text: "Reclaim me with the screenshot",
                attachments: [{ ref: "att_shot", fileName: "shot.png", mime: "image/png", bytes: 64 }],
              }
            : null;
        },
      },
    },
  } as never);

  const ok = await methods.resolveUnstartedTurnForReclaim!("s-1", "turn-7");
  assert.deepEqual(ok, {
    transcriptMessageId: "m-u2",
    turnId: "turn-7",
    inputKind: "sendText",
    text: "Reclaim me with the screenshot",
    attachments: [{ ref: "att_shot", fileName: "shot.png", mime: "image/png", bytes: 64 }],
  });
  assert.equal(asked[0], "m-u2", "the projection is queried by the product turn id first");

  // Streaming assistant activity that the store has not persisted yet must still lock reclaim.
  projectedHasAssistant = true;
  assert.equal(await methods.resolveUnstartedTurnForReclaim!("s-1", "turn-7"), null);
});

test("row 3402 clause 3: timed-out Bash commands inside automation turns never auto-background", () => {
  assert.equal(isBashAutoBackgroundEligible({ command: "pnpm test" }), true);
  assert.equal(isBashAutoBackgroundEligible({ command: "pnpm test" }, { automationTurn: false }), true);
  assert.equal(isBashAutoBackgroundEligible({ command: "pnpm test" }, { automationTurn: true }), false);
});

test("row 3402 clause 2: WebFetch default Always allow rules scope strictly to domain:<host> and fail closed on invalid URLs", async () => {
  const { buildDefaultPermissionUpdates } = await import("../../core/src/tool/executor/permission-suggestions.js");
  const { buildProtocolPermissionOptions } = await import("../src/permission-options.js");

  const validUpdates = buildDefaultPermissionUpdates("WebFetch", {
    url: "https://Docs.Site-A.Example.Invalid/guide/intro?tab=1",
    prompt: "Read it",
  });
  assert.deepEqual(validUpdates, [
    {
      type: "addRules",
      behavior: "allow",
      rules: [{ toolName: "WebFetch", ruleContent: "domain:docs.site-a.example.invalid" }],
    },
  ]);

  // Malformed or missing URL never generates a blanket unscoped WebFetch rule.
  assert.deepEqual(buildDefaultPermissionUpdates("WebFetch", { url: "not-a-url" }), []);
  assert.deepEqual(buildDefaultPermissionUpdates("WebFetch", {}), []);

  const optionsValid = buildProtocolPermissionOptions({
    toolName: "WebFetch",
    input: { url: "https://docs.site-a.example.invalid/other/path" },
  });
  const alwaysValid = optionsValid.find((option) => option.kind === "allow_always");
  assert.ok(alwaysValid);
  assert.deepEqual(alwaysValid.response.permissionUpdates, [
    {
      type: "addRules",
      behavior: "allow",
      rules: [{ toolName: "WebFetch", ruleContent: "domain:docs.site-a.example.invalid" }],
    },
  ]);

  const optionsInvalid = buildProtocolPermissionOptions({
    toolName: "WebFetch",
    input: { url: "not-a-url" },
  });
  assert.equal(optionsInvalid.some((option) => option.kind === "allow_always"), false);
});
