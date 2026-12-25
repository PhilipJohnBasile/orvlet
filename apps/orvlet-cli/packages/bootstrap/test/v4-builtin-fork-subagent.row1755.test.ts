// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-builtin-fork-subagent.row1755.test.ts
// The built-in `fork` agent type (specs/forked-subagents.md "The built-in `fork` agent type")
// through the real protocol agent (fake desktop Host) and a scripted OpenAI-compatible model on
// 127.0.0.1, with no profile file: the parent hands a side task to `subagent_type: "fork"`; the child
// starts with the parent's conversation and prompt cache key, runs in the background, works with a
// tool, and only its final message comes back to the parent.
import assert from "node:assert/strict";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

type Body = Record<string, unknown>;
type Message = { role: string; content?: unknown; tool_calls?: unknown };
const messagesOf = (body: Body) => (body.messages as Message[]) ?? [];
const textOf = (message: Message | undefined) =>
  typeof message?.content === "string" ? message.content : JSON.stringify(message?.content ?? "");
const lastUser = (body: Body) => textOf(messagesOf(body).filter((message) => message.role === "user").at(-1));
const leadingSystem = (list: Message[]) => {
  let count = 0;
  while (count < list.length && list[count]!.role === "system") count += 1;
  return count;
};

test("the built-in fork inherits the conversation, runs in the background and returns only its result", { timeout: 180_000 }, async () => {
  const parentRequests: Body[] = [];
  const childRequests: Body[] = [];
  const notificationRequests: Body[] = [];
  let childSteps = 0;
  const respond = (body: Body): ModelStep => {
    const last = lastUser(body);
    // A capability-hint system reminder can follow the notification as the final user message, so look at the last two.
    const recentUsers = messagesOf(body).filter((message) => message.role === "user").slice(-2).map((message) => textOf(message));
    if (recentUsers.some((text) => text.includes("task-notification"))) {
      notificationRequests.push(body);
      return { text: "Parent relayed the fork result." };
    }
    if (last.includes("[[FORKTASK]]")) {
      childRequests.push(body);
      childSteps += 1;
      if (childSteps === 1) {
        return { toolCall: { name: "Bash", arguments: { command: "printf CHILD%s STEPOUTPUT", description: "Print a marker" } } };
      }
      return { text: "FORKRESULT: the side task is done." };
    }
    if (last.includes("[[PARENT]]")) {
      parentRequests.push(body);
      if (parentRequests.length === 1) {
        return {
          toolCall: {
            name: "Agent",
            arguments: { description: "Side task", prompt: "[[FORKTASK]] Check the side task.", subagent_type: "fork" },
          },
        };
      }
      return { text: "Parent done." };
    }
    return { text: "Fixture title" };
  };
  const harness = await startProtocolAgent(respond, {
    modelProperties: { contextWindow: 200_000, promptProfile: "full" },
    apiExtra: { promptCacheKey: "prompt_cache_key" },
  });
  try {
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "yolo" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "We decided the colour is TEAL-CONTEXT. [[PARENT]]: fork a helper." });
    await harness.host.waitFor(() => notificationRequests.length > 0, 120_000, "the parent's request with the fork's completion notification");

    // The parent was offered the built-in type without any profile file.
    const agentTool = (parentRequests[0]!.tools as Array<{ function?: { name?: string; description?: string } }>).find(
      (tool) => tool.function?.name === "Agent",
    );
    assert.ok(agentTool, "the parent was offered Agent");
    assert.match(String(agentTool.function?.description), /- fork: Forks you: starts with this whole conversation/u);

    // Background: the Agent call's own result is the launch notice, not the child's answer.
    const afterLaunch = JSON.stringify(messagesOf(parentRequests[1]!));
    assert.match(afterLaunch, /Async agent launched successfully/u, "the fork launched in the background");
    assert.doesNotMatch(afterLaunch, /FORKRESULT/u);

    // The child starts with the parent's conversation (and system prompt) and the parent's cache key.
    const parent = messagesOf(parentRequests[0]!);
    const child = messagesOf(childRequests[0]!);
    const parentHistory = parent.slice(leadingSystem(parent));
    assert.deepEqual(child.slice(leadingSystem(child)).slice(0, parentHistory.length), parentHistory, "the child continues the parent's conversation");
    assert.equal(JSON.stringify(child.slice(0, leadingSystem(child))), JSON.stringify(parent.slice(0, leadingSystem(parent))));
    assert.match(JSON.stringify(child), /TEAL-CONTEXT/u);
    assert.match(String(parentRequests[0]!.prompt_cache_key), /^orvlet-[0-9a-f]{32}$/u);
    assert.equal(childRequests[0]!.prompt_cache_key, parentRequests[0]!.prompt_cache_key, "the parent's prompt cache key");

    // The child worked with a tool: its second request carries the Bash output.
    assert.ok(childRequests.length >= 2);
    assert.match(JSON.stringify(messagesOf(childRequests[1]!)), /CHILDSTEPOUTPUT/u);

    // Only the result comes back: the notification carries the final message, not the working steps.
    const notified = JSON.stringify(messagesOf(notificationRequests[0]!));
    assert.match(notified, /FORKRESULT: the side task is done\./u);
    assert.doesNotMatch(notified, /CHILDSTEPOUTPUT|printf CHILD/u, "the child's tool call and output stay out of the parent's context");
    await harness.host.waitForAnswer(sessionId, "Parent relayed the fork result.", 60_000);
    const stored = JSON.stringify((await harness.host.call("session/messages", { sessionId })).result);
    assert.doesNotMatch(stored, /CHILDSTEPOUTPUT/u, "the parent's transcript holds none of the child's steps");
  } finally {
    await harness.close();
  }
});
