// Run with: pnpm exec tsx --test tests/messaging-channels-handoff.row1524.test.ts
// Row 1524 (specs/messaging-channel-handoff-row1524.md): enrollment, permission-filtered retained
// context and an acknowledged handoff on the row-1373 /link substrate, against loopback channel
// doubles and a local HTTP acknowledgment endpoint. No live platform or human destination.
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { AgentContextLinkCodes } from "../packages/desktop/src/main/messagingChannels/agentContextLink.row1373.ts";
import {
  ChannelHandoffRegistry,
  type ChannelHandoffEnvelope,
} from "../packages/desktop/src/main/messagingChannels/channelHandoff.row1524.ts";

const CONVERSATION = { taskId: "task-1", workspace: "/workspace/project" };

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-handoff-test-"));
  t.after(async () => { await rm(dir, { recursive: true, force: true }); });
  const filePath = join(dir, "channel-handoff.json");
  const registry = new ChannelHandoffRegistry(filePath);
  await registry.load();
  return { registry, filePath, linkCodes: new AgentContextLinkCodes() };
}

test("only enrolled, allowlisted chats join with a link code; refusals are recorded and do not consume the code", async (t) => {
  const { registry, linkCodes } = await setup(t);
  const issued = linkCodes.issue(CONVERSATION.taskId, CONVERSATION.workspace);
  assert.ok(issued);

  // Unenrolled chat: refused, recorded, and the code survives for the enrolled chat.
  await assert.rejects(
    () => registry.joinViaLinkCode({ channelId: "telegram", chatId: "chat-stranger", allowlisted: true, code: issued.code, linkCodes }),
    /enrolled, allowlisted/u,
  );
  // Enrolled but not allowlisted is refused at enrollment time.
  await assert.rejects(
    () => registry.enroll({ channelId: "telegram", chatId: "chat-a", role: "participant", conversation: CONVERSATION, contextPermission: "reviewed-only", allowlisted: false }),
    /allowlisted/u,
  );
  await registry.enroll({ channelId: "telegram", chatId: "chat-a", role: "participant", conversation: CONVERSATION, contextPermission: "reviewed-only", allowlisted: true });
  const joined = await registry.joinViaLinkCode({ channelId: "telegram", chatId: "chat-a", allowlisted: true, code: issued.code, linkCodes });
  assert.deepEqual(joined.conversation, CONVERSATION);
  assert.ok(registry.listRefusals().length >= 2, "both refusals recorded");

  // A code naming a different conversation than the enrollment is refused and recorded.
  const other = linkCodes.issue("task-other", CONVERSATION.workspace);
  assert.ok(other);
  await assert.rejects(
    () => registry.joinViaLinkCode({ channelId: "telegram", chatId: "chat-a", allowlisted: true, code: other.code, linkCodes }),
    /different conversation/u,
  );
});

test("retained context matches the permission recorded at enrollment on each of two channel doubles", async (t) => {
  const { registry } = await setup(t);
  await registry.enroll({ channelId: "telegram", chatId: "chat-a", role: "participant", conversation: CONVERSATION, contextPermission: "reviewed-only", allowlisted: true });
  await registry.enroll({ channelId: "slack", chatId: "chat-b", role: "participant", conversation: CONVERSATION, contextPermission: "none", allowlisted: true });

  assert.equal((await registry.recordRetainedContext({ channelId: "telegram", chatId: "chat-a", text: "Reviewed summary", reviewed: true })).retained, true);
  assert.equal((await registry.recordRetainedContext({ channelId: "telegram", chatId: "chat-a", text: "Unreviewed text", reviewed: false })).retained, false);
  assert.equal((await registry.recordRetainedContext({ channelId: "slack", chatId: "chat-b", text: "From a no-permission chat", reviewed: true })).retained, false);

  assert.deepEqual(registry.retainedContextFor({ channelId: "telegram", chatId: "chat-a" }).map((entry) => entry.text), ["Reviewed summary"]);
  assert.deepEqual(registry.retainedContextFor({ channelId: "slack", chatId: "chat-b" }), []);
});

test("handoff delivers exactly the reviewed package, stays awaiting across restart, and completes only on the destination's acknowledgment", async (t) => {
  const { registry, filePath } = await setup(t);
  await registry.enroll({ channelId: "telegram", chatId: "chat-a", role: "participant", conversation: CONVERSATION, contextPermission: "reviewed-only", allowlisted: true });
  const destination = await registry.enroll({ channelId: "slack", chatId: "chat-human", role: "human-destination", conversation: CONVERSATION, contextPermission: "reviewed-only", allowlisted: true });

  // Loopback acknowledgment endpoint standing in for the enrolled human destination double.
  let received: ChannelHandoffEnvelope | null = null;
  let server: Server;
  const ackUrl = await new Promise<string>((resolve) => {
    server = createServer((request, response) => {
      const chunks: Buffer[] = [];
      request.on("data", (chunk: Buffer) => chunks.push(chunk));
      request.on("end", () => {
        const body = JSON.parse(Buffer.concat(chunks).toString("utf8")) as { handoffId?: string; ackToken?: string; enrollmentId?: string };
        void (async () => {
          // Acknowledge against a fresh registry loaded from disk (the post-restart one below is
          // the same file; this endpoint always uses a newly loaded instance).
          const fresh = new ChannelHandoffRegistry(filePath);
          await fresh.load();
          try {
            await fresh.acknowledge({ handoffId: body.handoffId ?? "", ackToken: body.ackToken ?? "", enrollmentId: body.enrollmentId ?? "" });
            response.writeHead(200, { "content-type": "application/json" }); response.end(JSON.stringify({ ok: true }));
          } catch {
            response.writeHead(403, { "content-type": "application/json" }); response.end(JSON.stringify({ ok: false }));
          }
        })();
      });
    });
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      resolve(`http://127.0.0.1:${typeof address === "object" && address ? address.port : 0}/ack`);
    });
  });
  t.after(async () => { await new Promise<void>((resolve) => server.close(() => resolve())); });

  const reviewedPackage = "Reviewed context package: the task, its outcome, and the next step.";
  const handoff = await registry.triggerHandoff({
    conversation: CONVERSATION,
    destinationEnrollmentId: destination.id,
    reviewedPackage,
    deliver: async (_destination, envelope) => { received = envelope; },
  });
  assert.equal(received!.packageText, reviewedPackage, "exactly the reviewed package was delivered");
  assert.equal(handoff.status, "awaiting-acknowledgment");
  assert.equal(registry.isHandoffCompleted(handoff.id), false);

  // Survives restart, still not completed.
  const afterRestart = new ChannelHandoffRegistry(filePath);
  await afterRestart.load();
  assert.equal(afterRestart.handoff(handoff.id)?.status, "awaiting-acknowledgment");
  assert.equal(afterRestart.isHandoffCompleted(handoff.id), false);

  // A wrong acknowledgment token is refused and recorded.
  const wrong = await fetch(ackUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handoffId: handoff.id, ackToken: "wrong", enrollmentId: destination.id }) });
  assert.equal(wrong.status, 403);
  const stillAwaiting = new ChannelHandoffRegistry(filePath);
  await stillAwaiting.load();
  assert.equal(stillAwaiting.isHandoffCompleted(handoff.id), false);
  assert.ok(stillAwaiting.listRefusals().some((refusal) => refusal.action === "acknowledge"));

  // The destination double acknowledges with the envelope token.
  const right = await fetch(ackUrl, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ handoffId: handoff.id, ackToken: received!.ackToken, enrollmentId: destination.id }) });
  assert.equal(right.status, 200);
  const completed = new ChannelHandoffRegistry(filePath);
  await completed.load();
  assert.equal(completed.isHandoffCompleted(handoff.id), true);
  assert.ok(completed.listOutcomes().some((outcome) => outcome.kind === "handoff-acknowledged" && outcome.handoffId === handoff.id), "outcome record shows the handoff result");

  // A handoff to a non-destination enrollment is refused and delivers nothing.
  let delivered = false;
  const participant = completed.listEnrollments().find((enrollment) => enrollment.role === "participant")!;
  await assert.rejects(
    () => completed.triggerHandoff({ conversation: CONVERSATION, destinationEnrollmentId: participant.id, reviewedPackage, deliver: async () => { delivered = true; } }),
    /human destination/u,
  );
  assert.equal(delivered, false);
});
