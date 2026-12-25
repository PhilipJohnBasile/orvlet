// Row 230 focused production-route acceptance: each supported connector starts a task and relays
// an explicitly enabled, one-time approval through its real connector against loopback fixtures.
import assert from "node:assert/strict";
import test from "node:test";
import type { MessagingPlatform, RemoteTaskDetail } from "../packages/shared/src/index.ts";
import { assistant, detail, say, setup, WORKSPACE } from "./messaging-channels-harness.ts";
import { waitFor } from "./messaging-channels-fakes.ts";

const cases: ReadonlyArray<{
  platform: MessagingPlatform;
  senderId: string;
  chatId: string;
  send(harness: Awaited<ReturnType<typeof setup>>, text: string): void;
}> = [
  {
    platform: "telegram",
    senderId: "5",
    chatId: "77",
    send: (harness, text) => say(harness, text),
  },
  {
    platform: "slack",
    senderId: "U1",
    chatId: "D1",
    send: (harness, text) => harness.fakes.pushSlack({ channel: "D1", user: "U1", text }),
  },
  {
    platform: "discord",
    senderId: "111",
    chatId: "DM1",
    send: (harness, text) =>
      harness.fakes.pushDiscord({ channelId: "DM1", authorId: "111", content: text }),
  },
];

for (const { platform, senderId, chatId, send } of cases) {
  test(`${platform}: allowed direct message starts an Ask task and relays a one-time approval`, async (t) => {
    const harness = await setup(t, platform);
    const { controller, channelId, window, fakes } = harness;
    assert.ok((await controller.command({ type: "addSender", channelId, senderId })).ok);
    assert.ok(
      (
        await controller.command({
          type: "update",
          channelId,
          defaultWorkspace: WORKSPACE,
          approveFromChat: true,
        })
      ).ok,
    );

    send(harness, "run the requested safe command");
    const task = await waitFor(() => window.tasks.get("task-1"), 5_000, "task start");
    assert.match(
      task.texts[0]!,
      new RegExp(
        `\\(${platform === "telegram" ? "Telegram" : platform === "slack" ? "Slack" : "Discord"}\\)\\.\\n<untrusted-web-content`,
        "u",
      ),
    );

    const pending: RemoteTaskDetail["pending"] = {
      kind: "approval",
      interactionId: `approval-${platform}`,
      title: "Allow Orvlet to run a shell command?",
      subject: "printf ready",
      canApprove: true,
      needsMac: false,
      canDeny: true,
    };
    controller.handleReport({
      taskId: task.taskId,
      detail: detail(task.taskId, "approval", [], pending),
    });
    const code = await waitFor(
      () => /\/approve ([A-Z0-9]{3}) to approve once/u.exec(fakes.textsTo(chatId).join("\n"))?.[1],
      5_000,
      "approval code",
    );
    send(harness, `/approve ${code}`);
    await waitFor(() => fakes.textsTo(chatId).includes("Approved once."), 5_000, "approval result");
    assert.deepEqual(window.requests.find((request) => request.method === "task.answer")?.params, {
      taskId: task.taskId,
      interactionId: `approval-${platform}`,
      action: "approve",
    });

    controller.handleReport({
      taskId: task.taskId,
      detail: detail(task.taskId, "running", [assistant(1, "Working…", true)]),
    });
    controller.handleReport({
      taskId: task.taskId,
      detail: detail(task.taskId, "done", [assistant(1, "Working… done.")]),
    });
    await waitFor(
      () => fakes.textsTo(chatId).includes("Working… done."),
      8_000,
      "assistant response",
    );
    assert.ok(
      !fakes.textsTo(chatId).some((message) => /full access|edit automatically/iu.test(message)),
    );
  });
}
