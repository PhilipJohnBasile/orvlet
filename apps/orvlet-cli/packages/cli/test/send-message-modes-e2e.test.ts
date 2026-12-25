// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/send-message-modes-e2e.test.ts
// Row 2899: a message from the lead to a running teammate is delivered under every permission mode of the built
// `orvlet exec` (non-interactive, so anything that would ask is denied): the ack says it reached the agent's active turn,
// and the teammate's next model request carries the text. Plan mode is read-only by design and refuses SendMessage;
// Auto-review is a desktop mode, covered by tests/fixtures/send-message-auto-review-real-app.row2899.mjs. Scripted model on 127.0.0.1 in an isolated home.
import assert from "node:assert/strict";
import { test } from "node:test";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

type ChatMessage = { role: string; content?: unknown };
const messagesOf = (body: Record<string, unknown>) => (body.messages as ChatMessage[] | undefined) ?? [];
const toolResults = (body: Record<string, unknown>) =>
  messagesOf(body)
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));
function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const CHILD = "CHILD-TASK-2899";
const MESSAGE = "MESSAGE-FROM-LEAD-2899";

for (const mode of ["build", "edit", "yolo"]) {
  test(`SendMessage to a running teammate is delivered in ${mode} mode (row 2899)`, { timeout: 120_000 }, async () => {
    const release = deferred();
    const childSaw = deferred<string>();
    let childRequests = 0;
    let ack = "";
    const model = await startFakeModel(async (body) => {
      const sent = JSON.stringify(messagesOf(body));
      if (sent.includes(CHILD) && !sent.includes("Start a teammate")) {
        childRequests += 1;
        if (childRequests === 1) {
          await release.promise;
          return { toolCall: { name: "Read", arguments: { file_path: "missing.txt" } } };
        }
        childSaw.resolve(sent);
        return { text: "Got the message." };
      }
      const results = toolResults(body);
      switch (results.length) {
        case 0:
          return { toolCall: { name: "Agent", arguments: { description: "Teammate", prompt: `${CHILD}: wait for instructions.`, subagent_type: "general-purpose", run_in_background: true } } };
        case 1: {
          const agentId = /agentId: (agent_[\w-]+)/u.exec(results[0]!)?.[1] ?? "";
          return { toolCall: { name: "SendMessage", arguments: { to: agentId, summary: "Instruction", message: MESSAGE } } };
        }
        case 2:
          ack = results[1]!;
          release.resolve();
          await childSaw.promise;
          return { text: "Teammate messaged." };
        default:
          return { text: "Teammate messaged." };
      }
    });
    const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
    try {
      const result = await runCli(["exec", "--cwd", home.workspace, "--mode", mode, "Start a teammate"], { env: home.env, cwd: home.workspace, timeoutMs: 100_000 });
      assert.equal(result.code, 0, result.stderr);
      assert.match(ack, /was sent to its active turn for local agent agent_/u, `ack in ${mode}: ${ack}`);
      assert.ok((await childSaw.promise).includes(MESSAGE), "the teammate's next request carries the message");
    } finally {
      release.resolve();
      await model.close();
      await home.cleanup();
    }
  });
}
