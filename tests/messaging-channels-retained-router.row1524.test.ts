// Row 1524 wave 4: the inbound router records retained context for enrolled chats only after a
// window accepted the text into a task (specs/messaging-channel-handoff-row1524.md,
// "Retained-context capture and channels UI").
// Run with: pnpm exec tsx --test tests/messaging-channels-retained-router.row1524.test.ts
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { ChannelHandoffRegistry } from "../packages/desktop/src/main/messagingChannels/channelHandoff.row1524.ts";
import { createRetainedContextRecorder } from "../packages/desktop/src/main/messagingChannels/channelsHandoffWiring.row1524.ts";
import { ChannelRouter } from "../packages/desktop/src/main/messagingChannels/channelRouter.ts";

const config = {
  id: "chan-1",
  platform: "telegram",
  name: "Bot",
  enabled: true,
  approveFromChat: false,
  defaultWorkspace: { key: "/work/app", label: "app" },
  allowedSenders: [{ id: "5", label: "Tess", addedAt: 1 }],
  createdAt: 1,
} as never;

function router(recordRetainedContext: (input: { channelId: string; chatId: string; text: string }) => Promise<void>) {
  const sent: string[] = [];
  const instance = new ChannelRouter({
    relay: {
      askFirst: async (method: string) =>
        method === "task.start"
          ? { ok: true, result: { taskId: "task-1" } }
          : { ok: true, result: { baselineItemId: -1 } },
      setState: () => {},
    } as never,
    config: () => config,
    outbox: () => ({ send: async (_chat: string, text: string) => void sent.push(text), stream: () => {}, forgetStreams: () => {} }) as never,
    link: () => null,
    setLink: () => {},
    consumeContextLink: () => null,
    recordRetainedContext,
    log: () => {},
    anyEnabled: () => true,
  });
  return { instance, sent };
}

const message = (text: string) => ({ chatId: "77", senderId: "5", senderLabel: "Tess", text }) as never;

test("router retains delivered ordinary text once, never commands, and survives a recorder failure", async () => {
  const retained: Array<{ channelId: string; chatId: string; text: string }> = [];
  const { instance } = router(async (input) => void retained.push(input));
  await instance.handle("chan-1", message("Please review the plan"));
  assert.deepEqual(retained, [{ channelId: "chan-1", chatId: "77", text: "Please review the plan" }]);
  await instance.handle("chan-1", message("/help"));
  assert.equal(retained.length, 1, "commands are not retained");
  instance.close();

  const failing = router(async () => {
    throw new Error("disk gone");
  });
  await failing.instance.handle("chan-1", message("Still delivered"));
  assert.ok(failing.sent.some((text) => text.includes("Started a task")), "message handling continues");
  failing.instance.close();
});

test("the recorder reaches the registry only for actively enrolled chats and honors permission", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-retained-"));
  t.after(async () => rm(dir, { recursive: true, force: true }));
  const registry = new ChannelHandoffRegistry(join(dir, "handoff.json"));
  await registry.load();
  let changed = 0;
  const record = createRetainedContextRecorder({ registry, onChanged: () => (changed += 1) });

  // Unenrolled: no retention and no recorded refusal for ordinary traffic.
  await record({ channelId: "chan-1", chatId: "77", text: "hello" });
  assert.equal(registry.listRefusals().length, 0);
  assert.equal(changed, 0);

  await registry.enroll({
    channelId: "chan-1",
    chatId: "77",
    role: "participant",
    conversation: { taskId: "task-1", workspace: "/work/app" },
    contextPermission: "reviewed-only",
    allowlisted: true,
  });
  await record({ channelId: "chan-1", chatId: "77", text: "reviewed context" });
  assert.equal(changed, 1);
  assert.deepEqual(
    registry.retainedContextFor({ channelId: "chan-1", chatId: "77" }).map((entry) => entry.text),
    ["reviewed context"],
  );

  await registry.enroll({
    channelId: "chan-1",
    chatId: "88",
    role: "participant",
    conversation: { taskId: "task-1", workspace: "/work/app" },
    contextPermission: "none",
    allowlisted: true,
  });
  await record({ channelId: "chan-1", chatId: "88", text: "must not retain" });
  assert.equal(changed, 1, "permission none retains nothing");
  assert.equal(registry.retainedContextFor({ channelId: "chan-1", chatId: "88" }).length, 0);
});
