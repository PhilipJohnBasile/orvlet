// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/team-board-cd-e2e.test.ts
// specs/agent-teams.md, "Owner": the board key of a task without a workspace identity is its
// original workspace root, and its subagents inherit that key. After the lead's Bash `cd` into a
// subfolder, a worker it dispatches (whose working directory is now that subfolder) still writes
// the task's one board. Built CLI, scripted model on 127.0.0.1, isolated home. Needs the CLI bundle.
import assert from "node:assert/strict";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { test } from "node:test";
import { readHomeTeamBoard } from "./team-board-helper.ts";
import { createIsolatedHome, runCli, startFakeModel, type ModelStep } from "./headless-harness.ts";

type ChatMessage = { role: string; content?: unknown };
const messagesOf = (body: Record<string, unknown>) => (body.messages as ChatMessage[] | undefined) ?? [];
const toolResults = (body: Record<string, unknown>) =>
  messagesOf(body)
    .filter((message) => message.role === "tool")
    .map((message) => (typeof message.content === "string" ? message.content : JSON.stringify(message.content ?? "")));

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((done) => (resolve = done));
  return { promise, resolve };
}

const LEAD_PROMPT = "Plan in the subfolder";

test("after the lead's cd, a dispatched worker still writes the task's one board", { timeout: 120_000 }, async () => {
  const workerDone = deferred();
  let workerSteps = 0;
  let cdResult = "";
  const revisionOf = (text: string) => Number(/"revision":(\d+)/u.exec(text)?.[1] ?? 0);
  const model = await startFakeModel(async (body): Promise<ModelStep> => {
    const sent = JSON.stringify(messagesOf(body));
    const results = toolResults(body);
    if (!sent.includes(LEAD_PROMPT)) {
      const cardId = /Your card: (card_[\w-]+)/u.exec(sent)?.[1] ?? "";
      const name = /You are teammate \W*(worker-[\w-]+)/u.exec(sent)?.[1] ?? "";
      workerSteps += 1;
      if (workerSteps === 1) return { toolCall: { name: "TeamBoard", arguments: { action: "get", card_id: cardId, as: name } } };
      if (workerSteps === 2) return { toolCall: { name: "TeamBoard", arguments: { action: "claim", card_id: cardId, revision: revisionOf(results.at(-1)!), as: name } } };
      if (workerSteps === 3) {
        return { toolCall: { name: "TeamBoard", arguments: { action: "status", card_id: cardId, revision: revisionOf(results.at(-1)!), status: "done", as: name } } };
      }
      workerDone.resolve();
      return { text: "Worker finished." };
    }
    switch (results.length) {
      case 0:
        return { toolCall: { name: "Bash", arguments: { command: "cd sub && pwd", description: "Enter the subfolder" } } };
      case 1:
        cdResult = results[0]!;
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Refactor sub" } } };
      case 2:
        return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 1 } } };
      case 3:
        await workerDone.promise;
        return { text: "Done after cd." };
      default:
        return { text: "Done after cd." };
    }
  });
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    await mkdir(join(home.workspace, "sub"), { recursive: true });
    const result = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", LEAD_PROMPT], {
      env: home.env,
      cwd: home.workspace,
      timeoutMs: 100_000,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(cdResult, /sub/u, cdResult);
    // One board (the helper asserts exactly one board folder), with the worker's work on it.
    const { state } = await readHomeTeamBoard(home);
    assert.equal(state.cards.length, 1);
    assert.equal(state.cards[0]!.status, "done");
    assert.match(state.cards[0]!.assignee ?? "", /^worker-/u);
  } finally {
    workerDone.resolve();
    await model.close();
    await home.cleanup();
  }
});
