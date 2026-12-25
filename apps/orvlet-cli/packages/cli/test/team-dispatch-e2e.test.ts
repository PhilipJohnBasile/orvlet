// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/team-dispatch-e2e.test.ts
// Queue-driven team workers (specs/agent-teams.md, "Dispatch" and "Goal tree") through the built
// `orvlet exec` with a scripted model on 127.0.0.1 in an isolated home: the lead builds a goal tree
// with a dependency, TeamDispatch starts workers only for ready cards and only up to the cap, the
// workers run at the same time (as agents inside the CLI process, not as extra processes), claim
// and finish their cards, and a second dispatch picks up the cards that became ready.
// Needs the CLI bundle built.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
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

/** Processes descending from this test process (the CLI and anything it spawned). */
function descendantProcessCount(): number {
  const rows = execFileSync("ps", ["-A", "-o", "pid=,ppid="], { encoding: "utf8" })
    .trim()
    .split("\n")
    .map((line) => line.trim().split(/\s+/u).map(Number) as [number, number]);
  const children = new Map<number, number[]>();
  for (const [pid, ppid] of rows) children.set(ppid, [...(children.get(ppid) ?? []), pid]);
  let count = 0;
  const stack = [...(children.get(process.pid) ?? [])];
  while (stack.length > 0) {
    const pid = stack.pop()!;
    count += 1;
    stack.push(...(children.get(pid) ?? []));
  }
  return count;
}

const LEAD_PROMPT = "Run the release as a team";

for (const auto of [false, true]) test(`TeamDispatch ${auto ? "keeps the queue moving on its own (row 2898)" : "starts workers for ready cards up to the cap and again when cards become ready"}`, { timeout: 180_000 }, async () => {
  const ids: Record<string, string> = {};
  const workerRequests = new Map<string, number>();
  const workersSeen = new Set<string>();
  const firstWaveRunning = deferred();
  const releaseFirstWave = deferred();
  const done = new Map<string, ReturnType<typeof deferred>>();
  const doneOf = (card: string) => {
    if (!done.has(card)) done.set(card, deferred());
    return done.get(card)!;
  };
  let processesDuringWave = -1;
  const dispatches: Array<Record<string, unknown>> = [];
  let listed = "";

  async function worker(body: Record<string, unknown>, sent: string): Promise<ModelStep> {
    const cardId = /Your card: (card_[\w-]+)/u.exec(sent)?.[1] ?? "";
    const name = /You are teammate \W*(worker-[\w-]+)/u.exec(sent)?.[1] ?? "";
    const step = (workerRequests.get(cardId) ?? 0) + 1;
    workerRequests.set(cardId, step);
    const results = toolResults(body);
    if (step === 1) {
      workersSeen.add(cardId);
      if (cardId === ids.A || cardId === ids.B) {
        if (workersSeen.has(ids.A!) && workersSeen.has(ids.B!)) firstWaveRunning.resolve();
        await releaseFirstWave.promise;
      }
      return { toolCall: { name: "TeamBoard", arguments: { action: "get", card_id: cardId, as: name } } };
    }
    if (step === 2) {
      const revision = (parseTeamResult(results.at(-1)!) as { card: { revision: number } }).card.revision;
      return { toolCall: { name: "TeamBoard", arguments: { action: "claim", card_id: cardId, revision, as: name } } };
    }
    if (step === 3) {
      const claim = parseTeamResult(results.at(-1)!) as { ok: boolean; card: { revision: number } };
      assert.equal(claim.ok, true, results.at(-1));
      return { toolCall: { name: "TeamBoard", arguments: { action: "status", card_id: cardId, revision: claim.card.revision, status: "done", as: name } } };
    }
    doneOf(cardId).resolve();
    return { text: `Finished ${cardId}.` };
  }

  const model = await startFakeModel(async (body) => {
    const sent = JSON.stringify(messagesOf(body));
    if (process.env.TEAM_TRACE) console.error("REQ", sent.includes(LEAD_PROMPT) ? "lead" : "worker", toolResults(body).length, toolResults(body).at(-1)?.slice(0, 300));
    if (!sent.includes(LEAD_PROMPT)) return worker(body, sent);
    const results = toolResults(body);
    const card = (index: number) => (parseTeamResult(results[index]!) as { card: { id: string } }).card.id;
    switch (results.length) {
      case 0:
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Release 2.0", assignee: "lead" } } };
      case 1:
        ids.root = card(0);
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Changelog", parent_id: ids.root } } };
      case 2:
        ids.A = card(1);
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Version bump", parent_id: ids.root } } };
      case 3:
        ids.B = card(2);
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Release notes", parent_id: ids.root, depends_on: [ids.A] } } };
      case 4:
        ids.C = card(3);
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Docs site", parent_id: ids.root } } };
      case 5:
        ids.D = card(4);
        return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 2, auto_continue: auto } } };
      case 6:
        dispatches.push(parseTeamResult(results[5]!));
        await firstWaveRunning.promise;
        return { toolCall: { name: "ListAgents", arguments: { status: "running" } } };
      case 7:
        listed = results[6]!;
        processesDuringWave = descendantProcessCount();
        releaseFirstWave.resolve();
        await Promise.all([doneOf(ids.A!).promise, doneOf(ids.B!).promise]);
        // Let the runtime record both workers as finished before dispatching again.
        await new Promise((resolve) => setTimeout(resolve, 300));
        if (auto) {
          // No second lead call to TeamDispatch: the runtime must start C and D by itself.
          await Promise.all([doneOf(ids.C!).promise, doneOf(ids.D!).promise]);
          return { toolCall: { name: "TeamBoard", arguments: { action: "list" } } };
        }
        return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 2, auto_continue: false } } };
      case 8:
        if (!auto) dispatches.push(parseTeamResult(results[7]!));
        await Promise.all([doneOf(ids.C!).promise, doneOf(ids.D!).promise]);
        return { toolCall: { name: "TeamBoard", arguments: { action: "list" } } };
      default:
        return { text: "Release done." };
    }
  });
  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    const result = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", LEAD_PROMPT], {
      env: home.env,
      cwd: home.workspace,
      timeoutMs: 150_000,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Release done\./u);

    // First wave: A, B and D are ready (C waits for A; the root is the lead's), the cap is 2.
    const [first, second] = [dispatches[0], dispatches[1] ?? { running_before: 0, dispatched: [ids.C, ids.D].map((card_id) => ({ card_id })), waiting: 0 }] as Array<{
      cap: number;
      running_before: number;
      dispatched: Array<{ card_id: string; worker: string; agent_id: string }>;
      waiting: number;
    }>;
    assert.equal(first!.cap, 2);
    assert.equal(first!.running_before, 0);
    assert.deepEqual(first!.dispatched.map((entry) => entry.card_id), [ids.A, ids.B]);
    assert.equal(first!.waiting, 1, "D waits for a free slot");
    // Both first-wave workers ran at the same time, as agents inside the CLI process.
    const running = parseTeamResult(listed) as { agents: Array<{ description: string; status: string }> };
    assert.equal(running.agents.filter((agent) => agent.description.startsWith("Team worker ")).length, 2, listed);
    assert.ok(processesDuringWave >= 1 && processesDuringWave <= 4, `processes during the wave: ${processesDuringWave}`);
    // Second wave: C became ready when A was done; D was still waiting.
    assert.equal(second!.running_before, 0);
    assert.deepEqual(second!.dispatched.map((entry) => entry.card_id).sort(), [ids.C, ids.D].sort());
    assert.equal(second!.waiting, 0);

    const { state } = await readHomeTeamBoard(home);
    const byId = new Map(state.cards.map((card) => [card.id, card]));
    for (const id of [ids.A, ids.B, ids.C, ids.D]) {
      const card = byId.get(id!)!;
      assert.equal(card.status, "done", id);
      assert.equal(card.assignee, `worker-${id!.replace(/^card_/u, "")}`);
      assert.equal(card.parentId, ids.root);
    }
    assert.deepEqual(byId.get(ids.C!)!.dependsOn, [ids.A]);
    assert.equal(byId.get(ids.root!)!.assignee, "lead");
    assert.equal(workerRequests.size, 4, "one worker per card, never two");
  } finally {
    firstWaveRunning.resolve();
    releaseFirstWave.resolve();
    for (const entry of done.values()) entry.resolve();
    await model.close();
    await home.cleanup();
  }
});
