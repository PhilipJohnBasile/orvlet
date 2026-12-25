// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/subagent-control-e2e.test.ts
// Subagent control through the built `orvlet exec` against a scripted model on 127.0.0.1 in an
// isolated home (specs/background-tasks.md, specs/agent-profiles.md): a real background agent is
// launched with Agent, steered with SendMessage while its turn runs, stopped with TaskStop, listed
// with ListAgents, and revived by a later SendMessage that resumes its stored transcript.
// Needs the CLI bundle built.
import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { createIsolatedHome, runCli, startFakeModel } from "./headless-harness.ts";

type ChatMessage = { role: string; content?: unknown };

function messagesOf(body: Record<string, unknown>): ChatMessage[] {
  return (body.messages as ChatMessage[] | undefined) ?? [];
}

function toolResults(body: Record<string, unknown>): string[] {
  return messagesOf(body)
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));
}

function deferred<T = void>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => (resolve = done));
  return { promise, resolve };
}

const CHILD_MARKER = "CHILD-TASK-7c1e";
const STEER_MARKER = "STEER-FROM-PARENT-2b9d";
const REVIVE_MARKER = "REVIVE-FROM-PARENT-51aa";
const REPLY_MARKER = "REPLY-TO-COORDINATOR-93fe";

test("a background agent is steered by SendMessage, replies with RespondToCoordinator, is listed by ListAgents, stopped by TaskStop and revived by a later SendMessage", async () => {
  const releaseChild = deferred();
  const childSawSteer = deferred<string>();
  const childRevived = deferred<string>();
  const childReplied = deferred();
  const parentRequests: string[] = [];
  let parentResults: string[] = [];
  let agentId = "";
  let childRequests = 0;
  const model = await startFakeModel(async (body) => {
    const sent = JSON.stringify(messagesOf(body));
    const isChild = sent.includes(CHILD_MARKER) && !sent.includes("Spawn a helper");
    if (isChild) {
      childRequests += 1;
      if (sent.includes(REVIVE_MARKER)) {
        childRevived.resolve(sent);
        return { text: "Child finished after revival." };
      }
      if (childRequests === 1) {
        // Hold the child's first model call until the parent has sent its message.
        await releaseChild.promise;
        return { toolCall: { name: "Read", arguments: { file_path: "package.json" } } };
      }
      if (childRequests === 2) {
        childSawSteer.resolve(sent);
        // Answer the coordinator while the work continues.
        return { toolCall: { name: "RespondToCoordinator", arguments: { summary: "Ack", message: REPLY_MARKER } } };
      }
      childReplied.resolve();
      // Keep the child running until TaskStop aborts this request.
      return new Promise(() => undefined);
    }
    parentResults = toolResults(body);
    parentRequests.push(sent);
    switch (parentResults.length) {
      case 0:
        return {
          toolCall: {
            name: "Agent",
            arguments: {
              description: "Helper task",
              prompt: `${CHILD_MARKER}: read package.json and report the scripts.`,
              subagent_type: "general-purpose",
              run_in_background: true,
            },
          },
        };
      case 1:
        agentId = /agentId: (agent_[\w-]+)/u.exec(parentResults[0]!)?.[1] ?? "";
        return { toolCall: { name: "SendMessage", arguments: { to: agentId, summary: "Extra detail", message: STEER_MARKER } } };
      case 2:
        return { toolCall: { name: "ListAgents", arguments: { status: "running" } } };
      case 3:
        releaseChild.resolve();
        await childReplied.promise;
        return { toolCall: { name: "TaskStop", arguments: { task_id: agentId } } };
      case 4:
        return { toolCall: { name: "ListAgents", arguments: {} } };
      case 5:
        return { toolCall: { name: "SendMessage", arguments: { to: agentId, summary: "Continue", message: REVIVE_MARKER } } };
      case 6:
        await childRevived.promise;
        return { toolCall: { name: "TaskOutput", arguments: { task_id: agentId, block: true, timeout: 20_000 } } };
      default:
        return { text: "Helper handled." };
    }
  });
  // The full prompt profile offers the agent tools (a loopback fixture defaults to compact).
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    await writeFile(join(home.workspace, "package.json"), '{"scripts":{"test":"node --test"}}');
    const result = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", "Spawn a helper"], {
      env: home.env,
      cwd: home.workspace,
      timeoutMs: 90_000,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(parentResults[0]!, /Async agent launched successfully/u);
    assert.ok(agentId, parentResults[0]);
    // SendMessage was steered into the running agent's active turn...
    assert.match(parentResults[1]!, new RegExp(`was sent to its active turn for local agent ${agentId}`, "u"));
    // ...and the child's next model request carries the parent's message.
    assert.ok((await childSawSteer.promise).includes(STEER_MARKER));
    // ListAgents shows the running background agent.
    const running = JSON.parse(parentResults[2]!) as { agents: Array<Record<string, unknown>> };
    assert.equal(running.agents.length, 1, parentResults[2]);
    assert.deepEqual(
      { ...running.agents[0], started_at: undefined },
      { agent_id: agentId, agent_type: "general-purpose", description: "Helper task", status: "running", background: true, started_at: undefined },
    );
    // The child's RespondToCoordinator reply reached the parent's context.
    assert.ok(
      parentRequests.slice(4).some((request) => request.includes(REPLY_MARKER)),
      "the coordinator reply is delivered to the parent",
    );
    // TaskStop stopped the running agent.
    assert.match(parentResults[3]!, /Successfully stopped task/u);
    assert.match(parentResults[3]!, /"task_type":"local_agent"/u);
    // Once stopped, the agent is listed with its final status and end time.
    const all = JSON.parse(parentResults[4]!) as { agents: Array<Record<string, unknown>> };
    assert.equal(all.agents.length, 1, parentResults[4]);
    assert.equal(all.agents[0]!.agent_id, agentId);
    assert.notEqual(all.agents[0]!.status, "running", parentResults[4]);
    assert.equal(typeof all.agents[0]!.completed_at, "string");
    // A message to the stopped agent revives it in the background with its transcript.
    assert.match(parentResults[5]!, /was stopped \(\w+\); resumed it in the background/u);
    const revived = await childRevived.promise;
    assert.ok(revived.includes(REVIVE_MARKER), "the revived agent receives the new message");
    assert.ok(revived.includes(CHILD_MARKER), "the revived agent keeps its original task in its transcript");
    assert.match(parentResults[6]!, /Child finished after revival\./u);
    assert.match(result.stdout, /Helper handled\./u);
  } finally {
    await model.close();
    await home.cleanup();
  }
});
