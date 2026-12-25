// Run with: pnpm exec tsx --test tests/remote-control-phone-cards.row3203.test.ts
// Row 3203 (specs/remote-control.md): full phone web UI approvals & agent questions —
// structured user-input forms with attachments, secret-request Mac-only cards,
// link-another-environment cards, and child-thread approval badges.
import assert from "node:assert/strict";
import test from "node:test";
import { Script } from "node:vm";
import {
  remoteControlActionRequestSchema,
  remoteTaskDetailSchema,
  type RemoteControlAction,
  type RemoteControlActionRequest,
} from "../packages/shared/src/index.ts";
import {
  decideRemoteAction,
  projectRemoteTaskDetail,
} from "../packages/shared/src/remote-control-policy/remoteControlProjection.ts";
import { dispatchRemoteAction } from "../packages/shared/src/remote-control-policy/ownerAdapter.ts";
import type {
  CommandAck,
  CommandEnvelope,
  ConversationSnapshot,
  PendingInteraction,
} from "../packages/shared/src/orvlet-protocol-v4/index.ts";
import { REMOTE_CONTROL_WEB_ASSETS } from "../packages/services/src/remote-control/remoteControlWebAssets.ts";

const format = (descriptor: { id: string }) => descriptor.id;

function makeSnapshot(pending: PendingInteraction[]): ConversationSnapshot {
  return {
    sessionId: "task-3203",
    pendingInteractions: pending,
    meta: { title: "Phone cards task" },
    control: {
      phase: "running",
      canStop: true,
      activeWorks: [{ kind: "primaryTurn", foregroundExecutionId: "exec-1", startedAt: 1 }],
    },
    rows: { window: [], totalCount: 0, firstRowId: null },
  } as unknown as ConversationSnapshot;
}

function makeStructuredQuestion(extra: Record<string, unknown> = {}): PendingInteraction {
  return {
    interactionId: "q-form",
    kind: "userInput",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "userInput",
      prompt: "Configure deployment target",
      freeText: false,
      questions: [
        {
          header: "Target",
          question: "Which target?",
          options: [
            { value: "staging", label: "Staging", description: "Safe preview" },
            { value: "prod", label: "Production" },
          ],
        },
        {
          header: "Checks",
          question: "Which checks?",
          multiSelect: true,
          options: [
            { value: "lint", label: "Lint" },
            { value: "unit", label: "Unit tests" },
          ],
        },
      ],
      ...extra,
    },
  } as PendingInteraction;
}

test("row 3203: structured user-input form projects options, validates strictly, and forwards attachments", async () => {
  const snap = makeSnapshot([makeStructuredQuestion()]);
  const detail = projectRemoteTaskDetail(snap, "Task", format);
  assert.equal(remoteTaskDetailSchema.safeParse(detail).success, true);
  assert.equal(detail.pending?.kind, "question");
  if (detail.pending?.kind !== "question") return;
  assert.equal(detail.pending.questionKind, "structured");
  assert.equal(detail.pending.canAnswer, false);
  assert.equal(detail.pending.canAnswerForm, true);
  assert.equal(detail.pending.supportsAttachments, true);
  assert.equal(detail.pending.structuredQuestions?.length, 2);

  // Plain text alone cannot bypass a structured form.
  const plainBypass = remoteControlActionRequestSchema.parse({
    action: "answer",
    interactionId: "q-form",
    text: "staging",
  });
  assert.equal(decideRemoteAction(plainBypass, snap).kind, "refused");

  // Unoffered option and multi-pick on single-select are refused.
  const badOption = remoteControlActionRequestSchema.parse({
    action: "answer",
    interactionId: "q-form",
    answers: { "Which target?": ["root"], "Which checks?": ["lint"] },
  });
  assert.equal(decideRemoteAction(badOption, snap).kind, "refused");

  const tooManySingle = remoteControlActionRequestSchema.parse({
    action: "answer",
    interactionId: "q-form",
    answers: { "Which target?": ["staging", "prod"], "Which checks?": ["lint"] },
  });
  assert.equal(decideRemoteAction(tooManySingle, snap).kind, "refused");

  // Valid structured answers + optional note + staged attachment dispatch cleanly through ownerAdapter.
  const validReq: RemoteControlActionRequest = remoteControlActionRequestSchema.parse({
    action: "answer",
    interactionId: "q-form",
    answers: { "Which target?": ["staging"], "Which checks?": ["lint", "unit"] },
    text: "Run fast lane",
    uploads: [{ uploadId: "u-1" }],
  });
  const decision = decideRemoteAction(validReq, snap);
  assert.deepEqual(decision, {
    kind: "resolveInteraction",
    interactionId: "q-form",
    answer: {
      action: "accept",
      content: {
        answers: { "Which target?": "staging", "Which checks?": ["lint", "unit"] },
        note: "Run fast lane",
      },
    },
  });

  const sent: CommandEnvelope[] = [];
  const action: RemoteControlAction = {
    actionId: "a-1",
    taskId: "task-3203",
    request: validReq,
    device: { id: "d-1", name: "iPhone" },
    files: [{ uploadId: "u-1", path: "/tmp/staged/spec.png", fileName: "spec.png", mime: "image/png", bytes: 42 }],
  };
  const outcome = await new Promise((resolve) => {
    dispatchRemoteAction(
      {
        acquire: () => ({
          store: { getState: () => ({ snapshot: snap }), subscribe: () => () => {} },
          release: () => {},
        }),
        createCommand: (input) => ({ ...input, commandId: "cmd-1" }) as CommandEnvelope,
        sendCommand: async (command) => {
          sent.push(command);
          return { status: "accepted" } as CommandAck;
        },
      },
      action,
      resolve,
    );
  });
  assert.deepEqual(outcome, { outcome: "done" });
  assert.equal(sent.length, 1);
  assert.equal(sent[0]?.type, "resolveInteraction");
  assert.deepEqual((sent[0]!.payload as Record<string, unknown>).answer, {
    action: "accept",
    content: {
      answers: { "Which target?": "staging", "Which checks?": ["lint", "unit"] },
      note: "Run fast lane",
      attachments: [{ ref: "/tmp/staged/spec.png", fileName: "spec.png", mime: "image/png", bytes: 42 }],
    },
  });
});

test("row 3203: secret requests stay strictly Mac-only and reject secretReferences", () => {
  for (const payload of [
    { kind: "userInput", prompt: "Enter API key", freeText: true, sensitive: true },
    { kind: "userInput", prompt: "Enter token", freeText: true, toolName: "request_secret" },
    {
      kind: "userInput", prompt: "Enter on this Mac", freeText: false, toolName: "McpElicitation",
      mcpElicitation: { serverName: "Orvlet", message: "Private field", fields: [], presentation: "secretRequest" },
    },
  ]) {
    const snap = makeSnapshot([
      { interactionId: "q-sec", kind: "userInput", anchorRowId: null, createdAt: 1, payload } as PendingInteraction,
    ]);
    const detail = projectRemoteTaskDetail(snap, "Task", format);
    assert.equal(remoteTaskDetailSchema.safeParse(detail).success, true);
    assert.equal(detail.pending?.kind, "question");
    if (detail.pending?.kind !== "question") continue;
    assert.equal(detail.pending.questionKind, "secret");
    assert.equal(detail.pending.canAnswer, false);
    assert.equal(detail.pending.canAnswerForm, undefined);
    const decision = decideRemoteAction(
      remoteControlActionRequestSchema.parse({ action: "answer", interactionId: "q-sec", text: "sk-nope" }),
      snap,
    );
    assert.equal(decision.kind, "refused");
    if (decision.kind === "refused") assert.match(decision.message, /Secrets are never sent from a phone/u);
  }
  assert.equal(
    remoteControlActionRequestSchema.safeParse({
      action: "answer",
      interactionId: "q-sec",
      text: "x",
      secretReferences: { token: "ref-1" },
    }).success,
    false,
  );
});

test("row 3203: child-thread approvals and link-another-environment cards project cleanly", () => {
  const childApproval: PendingInteraction = {
    interactionId: "p-child",
    kind: "permission",
    anchorRowId: null,
    createdAt: 1,
    payload: {
      kind: "permission",
      toolCallId: "c-1",
      toolName: "link_environment",
      summary: "Link another environment over Tailscale",
      detail: { host: "studio-mac" },
      origin: {
        kind: "subagent",
        agentId: "agent-2",
        agentType: "research",
        childSessionId: "child-session-9",
        description: "Verify peer host",
        parentSessionId: "task-3203",
      },
      options: [
        { optionId: "allow", kind: "allowOnce", label: "Allow once" },
        { optionId: "deny", kind: "deny", label: "Deny" },
      ],
    },
  } as PendingInteraction;
  const detail = projectRemoteTaskDetail(makeSnapshot([childApproval]), "Task", format);
  assert.equal(remoteTaskDetailSchema.safeParse(detail).success, true);
  assert.equal(detail.pending?.kind, "approval");
  if (detail.pending?.kind !== "approval") return;
  assert.equal(detail.pending.approvalCategory, "environment_link");
  assert.deepEqual(detail.pending.childThread, {
    agentType: "research",
    childSessionId: "child-session-9",
    description: "Verify peer host",
  });
});

test("row 3203: phone /app.js script compiles cleanly and renders all 5 card types safely", () => {
  const script = REMOTE_CONTROL_WEB_ASSETS["/app.js"]!.body;
  assert.doesNotThrow(() => new Script(script));
  assert.equal(/innerHTML/u.test(script), false, "never inject raw HTML");
  assert.match(script, /child-thread-badge/u);
  assert.match(script, /environment-link-badge/u);
  assert.match(script, /secret-request-card/u);
  assert.match(script, /Secrets are never sent from a phone/u);
  assert.match(script, /send-structured-answer/u);
  assert.match(script, /answer-files/u);
});
