// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/room-turn-transport.test.ts
// Rooms (specs/model-rooms.md): room turns do not hold the agent's request queue — two turns run at
// the same time, a task request is not blocked behind a turn, and a tool approval answer reaches
// the turn that waits for it.
import assert from "node:assert/strict";
import { PassThrough } from "node:stream";
import test from "node:test";
import { orvletProtocolMethods } from "@orvlet/shared";
import { OrvletProtocolNdjsonConnection } from "../src/orvlet-protocol/transport.ts";

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

test("room turns run alongside each other and other requests; approvals are not queued behind them", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const started: string[] = [];
  const approval = deferred();
  let active = 0;
  let maxActive = 0;
  const connection = new OrvletProtocolNdjsonConnection({
    input,
    output,
    handleMessage: async (message) => {
      if (!("method" in message) || !("id" in message)) return undefined;
      started.push(String(message.id));
      if (message.method === orvletProtocolMethods.workspaceRoomTurn) {
        active += 1;
        maxActive = Math.max(maxActive, active);
        // The turn waits for the user's answer to its tool approval.
        await approval.promise;
        active -= 1;
      } else if (message.method === orvletProtocolMethods.workspaceRoomTurnApproval) {
        approval.resolve();
      }
      return { id: message.id, result: {} } as never;
    },
  });
  connection.start();
  const responses: string[] = [];
  output.on("data", (chunk: Buffer) => {
    for (const line of chunk.toString("utf8").split("\n").filter(Boolean)) responses.push(String(JSON.parse(line).id));
  });
  const send = (id: string, method: string) => input.write(`${JSON.stringify({ id, method, params: {} })}\n`);
  send("turn-1", orvletProtocolMethods.workspaceRoomTurn);
  send("turn-2", orvletProtocolMethods.workspaceRoomTurn);
  send("task", orvletProtocolMethods.workspaceGenerateText);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.deepEqual(started, ["turn-1", "turn-2", "task"], "neither turn holds the queue");
  assert.equal(maxActive, 2, "two room turns run at the same time");
  assert.ok(responses.includes("task"), "the task request answered while the turns wait");
  send("approve", orvletProtocolMethods.workspaceRoomTurnApproval);
  await new Promise((resolve) => setTimeout(resolve, 30));
  assert.ok(responses.includes("turn-1") && responses.includes("turn-2"), "the approval reached the waiting turns");
  input.end();
});
