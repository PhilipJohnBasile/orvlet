// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/orchestrate-e2e.test.ts
// /orchestrate (specs/agent-teams.md, "Orchestrator") through the built `orvlet exec` with a
// scripted model on 127.0.0.1 in an isolated home, across two CLI runs: the first run plans a goal
// tree on the team board, dispatches the ready card and ends with work left (plus a card held by a
// worker of a run that ended); the second run, `/orchestrate continue`, reads the same board,
// gives the stale card back to the queue, dispatches the remaining ready cards and closes the goal.
// Needs the CLI bundle built.
import assert from "node:assert/strict";
import { test } from "node:test";
import { parseTeamResult, readHomeTeamBoard } from "./team-board-helper.ts";
import { createIsolatedHome, runCli, startFakeModel, type ModelStep } from "./headless-harness.ts";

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

const COMMAND_MARKER = "act as this project's orchestrator";
const SKILL_MARKER = "You are the orchestrator of this project's team";

test("/orchestrate plans on the durable board and a later run resumes it", { timeout: 240_000 }, async () => {
  const ids: Record<string, string> = {};
  const workerDone = new Map<string, ReturnType<typeof deferred>>();
  const doneOf = (card: string) => {
    if (!workerDone.has(card)) workerDone.set(card, deferred());
    return workerDone.get(card)!;
  };
  const workerSteps = new Map<string, number>();
  const leadFirstPrompts: string[] = [];
  const skillResults: string[] = [];
  let run = 1;
  const card = (result: string) => (parseTeamResult(result) as { card: { id: string; revision: number } }).card;

  async function worker(body: Record<string, unknown>, sent: string): Promise<ModelStep> {
    const cardId = /Your card: (card_[\w-]+)/u.exec(sent)?.[1] ?? "";
    const name = /You are teammate \W*(worker-[\w-]+)/u.exec(sent)?.[1] ?? "";
    const step = (workerSteps.get(cardId) ?? 0) + 1;
    workerSteps.set(cardId, step);
    const results = toolResults(body);
    if (step === 1) return { toolCall: { name: "TeamBoard", arguments: { action: "get", card_id: cardId, as: name } } };
    if (step === 2) return { toolCall: { name: "TeamBoard", arguments: { action: "claim", card_id: cardId, revision: card(results.at(-1)!).revision, as: name } } };
    if (step === 3) {
      return { toolCall: { name: "TeamBoard", arguments: { action: "status", card_id: cardId, revision: card(results.at(-1)!).revision, status: "done", as: name } } };
    }
    doneOf(cardId).resolve();
    return { text: `Finished ${cardId}.` };
  }

  const model = await startFakeModel(async (body) => {
    const sent = JSON.stringify(messagesOf(body));
    if (!sent.includes(COMMAND_MARKER)) return worker(body, sent);
    const all = toolResults(body);
    // The command asks for the orchestrate skill; the lead loads it with the Skill tool first.
    if (all.length === 0) {
      leadFirstPrompts.push(sent);
      return { toolCall: { name: "Skill", arguments: { skill: "orchestrate" } } };
    }
    skillResults.push(all[0]!);
    const results = all.slice(1);
    if (run === 1) {
      switch (results.length) {
        case 0:
          return { toolCall: { name: "TeamBoard", arguments: { action: "list" } } };
        case 1:
          assert.match(results[0]!, /"cards":\[\]/u, "a new project's board is empty");
          return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Ship v2", assignee: "lead" } } };
        case 2:
          ids.root = card(results[1]!).id;
          return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Migrate config", parent_id: ids.root } } };
        case 3:
          ids.A = card(results[2]!).id;
          return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Update docs", parent_id: ids.root, depends_on: [ids.A] } } };
        case 4:
          ids.B = card(results[3]!).id;
          // A card a worker of an earlier, ended run still holds.
          return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Fix CI", parent_id: ids.root, assignee: "worker-gone" } } };
        case 5:
          ids.C = card(results[4]!).id;
          return { toolCall: { name: "TeamBoard", arguments: { action: "status", card_id: ids.C, revision: 1, status: "in_progress" } } };
        case 6:
          // auto_continue off (row 2898 made it the default): this scenario pauses between
          // runs, so the queue must not move on to B when A finishes in the first run.
          return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 2, auto_continue: false } } };
        case 7: {
          const dispatched = parseTeamResult(results[6]!) as { dispatched: Array<{ card_id: string }> };
          assert.deepEqual(dispatched.dispatched.map((entry) => entry.card_id), [ids.A], "only A is ready");
          await doneOf(ids.A!).promise;
          return { text: "Paused with work left." };
        }
        default:
          return { text: "Paused with work left." };
      }
    }
    // Run 2: resume from the board.
    switch (results.length) {
      case 0:
        return { toolCall: { name: "TeamBoard", arguments: { action: "list" } } };
      case 1: {
        const cards = (parseTeamResult(results[0]!) as { cards: Array<{ id: string; status: string; revision: number }> }).cards;
        assert.equal(cards.find((entry) => entry.id === ids.A)?.status, "done", "the first run's work is on the board");
        const stale = cards.find((entry) => entry.id === ids.C)!;
        return { toolCall: { name: "TeamBoard", arguments: { action: "assign", card_id: ids.C, revision: stale.revision, assignee: null } } };
      }
      case 2:
        return { toolCall: { name: "TeamBoard", arguments: { action: "status", card_id: ids.C, revision: card(results[1]!).revision, status: "todo" } } };
      case 3:
        return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 2, auto_continue: false } } };
      case 4: {
        const dispatched = parseTeamResult(results[3]!) as { dispatched: Array<{ card_id: string }> };
        assert.deepEqual(dispatched.dispatched.map((entry) => entry.card_id).sort(), [ids.B, ids.C].sort());
        await Promise.all([doneOf(ids.B!).promise, doneOf(ids.C!).promise]);
        return { toolCall: { name: "TeamBoard", arguments: { action: "get", card_id: ids.root } } };
      }
      case 5:
        return { toolCall: { name: "TeamBoard", arguments: { action: "status", card_id: ids.root, revision: card(results[4]!).revision, status: "done" } } };
      default:
        return { text: "Ship v2 is done." };
    }
  });
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    const first = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", "/orchestrate Ship v2"], {
      env: home.env,
      cwd: home.workspace,
      timeoutMs: 100_000,
    });
    assert.equal(first.code, 0, first.stderr);
    assert.match(first.stdout, /Paused with work left\./u);
    run = 2;
    const second = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", "/orchestrate continue"], {
      env: home.env,
      cwd: home.workspace,
      timeoutMs: 100_000,
    });
    assert.equal(second.code, 0, second.stderr);
    assert.match(second.stdout, /Ship v2 is done\./u);

    // Both runs' lead got the /orchestrate command and loaded the shipped skill.
    assert.equal(leadFirstPrompts.length, 2);
    assert.ok(skillResults.length > 0 && skillResults.every((result) => result.includes(SKILL_MARKER)), skillResults[0]?.slice(0, 500));
    assert.match(leadFirstPrompts[0]!, /Ship v2/u);
    assert.match(leadFirstPrompts[1]!, /continue/u);
    const { state } = await readHomeTeamBoard(home);
    const byId = new Map(state.cards.map((entry) => [entry.id, entry]));
    for (const id of [ids.root, ids.A, ids.B, ids.C]) assert.equal(byId.get(id!)!.status, "done", id);
    assert.equal(byId.get(ids.C!)!.assignee, `worker-${ids.C!.replace(/^card_/u, "")}`, "the stale card went to a new worker");
    // The two runs wrote from different lead sessions.
    assert.equal(state.actors.get("lead")?.size, 2);
  } finally {
    for (const entry of workerDone.values()) entry.resolve();
    await model.close();
    await home.cleanup();
  }
});
