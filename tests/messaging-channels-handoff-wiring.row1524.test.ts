// Row 1524 wiring: enrollment, /link gating and acknowledged handoff through the real
// MessagingChannelsController and its Settings commands, against the loopback Telegram double
// (specs/messaging-channel-handoff-row1524.md, "Wiring"). The registry's own state machine is
// covered by tests/messaging-channels-handoff.row1524.test.ts.
// Run with: pnpm exec tsx --test tests/messaging-channels-handoff-wiring.row1524.test.ts
import assert from "node:assert/strict";
import test from "node:test";
import type {
  MessagingChannelsWindowRequest,
  MessagingChannelsWindowResponse,
} from "../packages/shared/src/index.ts";
import { waitFor } from "./messaging-channels-fakes.ts";
import {
  allow,
  CHAT,
  chatTexts,
  say,
  SENDER,
  setup,
  WORKSPACE,
} from "./messaging-channels-harness.ts";

test("controller commands enroll chats, gate /link on enrollment, and complete a handoff only on acknowledgment", async (t) => {
  const harness = await setup(t, "telegram", { handoff: true });
  await allow(harness);
  assert.ok(
    (
      await harness.controller.command({
        type: "addSender",
        channelId: harness.channelId,
        senderId: "6",
        label: "Human",
      })
    ).ok,
  );
  assert.ok(
    (
      await harness.controller.command({
        type: "update",
        channelId: harness.channelId,
        defaultWorkspace: WORKSPACE,
      })
    ).ok,
  );
  say(harness, "Start the verified conversation");
  const task = await waitFor(() => harness.window.tasks.get("task-1"), 5_000, "task start");

  const originalAnswer = harness.window.answer.bind(harness.window);
  harness.window.answer = (
    request: MessagingChannelsWindowRequest,
  ): MessagingChannelsWindowResponse => {
    if (request.method === "task.link") {
      const params = request.params as { taskId: string };
      return harness.window.tasks.has(params.taskId)
        ? { requestId: request.requestId, ok: true, result: { taskId: params.taskId } }
        : {
            requestId: request.requestId,
            ok: false,
            error: { code: "not_found", message: "no task" },
          };
    }
    return originalAnswer(request);
  };

  // Enrollment refuses a sender who is not on the allowlist, and records the refusal.
  const refused = await harness.controller.command({
    type: "enrollChat",
    channelId: harness.channelId,
    chatId: "55",
    senderId: "404",
    role: "participant",
    taskId: task.taskId,
    workspace: WORKSPACE.key,
    contextPermission: "reviewed-only",
  });
  assert.equal(refused.ok, false);
  assert.ok(refused.state.handoff?.refusals.some((refusal) => refusal.action === "enroll"));

  for (const enrollment of [
    { chatId: String(CHAT), senderId: String(SENDER), role: "participant" as const },
    { chatId: "88", senderId: "6", role: "human-destination" as const },
  ]) {
    const enrolled = await harness.controller.command({
      type: "enrollChat",
      channelId: harness.channelId,
      ...enrollment,
      taskId: task.taskId,
      workspace: WORKSPACE.key,
      contextPermission: "reviewed-only",
    });
    assert.ok(enrolled.ok, enrolled.ok ? "" : enrolled.message);
  }
  const enrollments = harness.controller.getState().handoff!.enrollments;
  assert.equal(enrollments.length, 2);
  const destination = enrollments.find((enrollment) => enrollment.role === "human-destination")!;

  // An allowlisted but unenrolled chat (99) cannot spend the link code; the enrolled chat still can.
  const issued = await harness.controller.command({
    type: "createContextLink",
    taskId: task.taskId,
    workspace: WORKSPACE.key,
  });
  assert.ok(issued.ok && issued.contextLink);
  const { code } = issued.contextLink;
  harness.fakes.pushTelegram({
    chatId: 99,
    fromId: SENDER,
    text: `/link ${code}`,
    username: "tess",
  });
  await waitFor(
    () =>
      harness.fakes.textsTo("99").some((text) => text.includes("link code is invalid or expired")),
    5_000,
    "unenrolled chat refused",
  );
  assert.ok(
    harness.controller.getState().handoff?.refusals.some((refusal) => refusal.action === "link"),
    "the /link refusal is recorded",
  );
  say(harness, `/link ${code}`);
  await waitFor(
    () => chatTexts(harness).some((text) => text.includes("Linked this chat to the existing task")),
    5_000,
    "enrolled chat linked with the same code",
  );

  // Handoff: exactly the reviewed package reaches the destination double; awaiting until ack.
  const sent = await harness.controller.command({
    type: "triggerHandoff",
    taskId: task.taskId,
    workspace: WORKSPACE.key,
    destinationEnrollmentId: destination.id,
    reviewedPackage: "Reviewed summary: the build is fixed.",
  });
  assert.ok(sent.ok, sent.ok ? "" : sent.message);
  const delivered = await waitFor(
    () =>
      harness.fakes
        .textsTo("88")
        .find((text) => text.includes("Reviewed summary: the build is fixed.")),
    5_000,
    "handoff delivered to the destination chat",
  );
  const ackToken = /orvlet-handoff-ack-[A-Za-z0-9_-]+/u.exec(delivered)?.[0];
  assert.ok(ackToken, "the delivered envelope carries the acknowledgment token");
  const handoff = harness.controller.getState().handoff!.handoffs.at(-1)!;
  assert.equal(handoff.status, "awaiting-acknowledgment");
  assert.ok(
    !JSON.stringify(harness.controller.getState()).includes(ackToken),
    "the state never carries the ack token",
  );

  const wrong = await harness.controller.command({
    type: "acknowledgeHandoff",
    handoffId: handoff.id,
    enrollmentId: destination.id,
    ackToken: "orvlet-handoff-ack-wrong",
  });
  assert.equal(wrong.ok, false);
  assert.equal(
    harness.controller.getState().handoff!.handoffs.at(-1)!.status,
    "awaiting-acknowledgment",
  );

  const acknowledged = await harness.controller.command({
    type: "acknowledgeHandoff",
    handoffId: handoff.id,
    enrollmentId: destination.id,
    ackToken,
  });
  assert.ok(acknowledged.ok, acknowledged.ok ? "" : acknowledged.message);
  const finalState = harness.controller.getState().handoff!;
  assert.equal(finalState.handoffs.at(-1)!.status, "acknowledged");
  assert.ok(
    finalState.outcomes.some((outcome) => outcome.kind === "handoff-acknowledged"),
    "the outcome record shows the handoff result",
  );
});
