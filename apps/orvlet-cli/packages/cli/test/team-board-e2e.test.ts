// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/cli/test/team-board-e2e.test.ts
// Agent teams through the built `orvlet exec` against a scripted model on 127.0.0.1 in an isolated
// home (specs/agent-teams.md): a lead adds a card to the project's team board and starts two
// background teammates that race to claim it (exactly one wins); the winner hands the card to the
// other with a structured hand-off that lands in the loser's mailbox; the lead publishes to a
// channel the loser subscribed to and reads once; the lead hands the card to the running loser by
// agent id, which reaches the loser's next model request; and a second CLI run reads the same
// board from disk. Needs the CLI bundle built.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { test } from "node:test";
import { parseTeamResult, readHomeTeamBoard } from "./team-board-helper.ts";
import { createIsolatedHome, runCli, startFakeModel, type ModelStep } from "./headless-harness.ts";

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

const LEAD_PROMPT = "Form a team for the flaky test";
const HANDOFF_SUMMARY = "HANDOFF-SUMMARY-6b1f";
const SIGNAL = "BUILD-SIGNAL-0c9e";
const LEAD_HANDOFF = "LEAD-HANDOFF-f2a4";
const NAMES = ["alpha", "beta"] as const;
type Name = (typeof NAMES)[number];

test("teammates race to claim a card, hand it off, use channels and mailboxes, and the board persists", { timeout: 180_000 }, async () => {
  let cardId = "";
  const agentIds: Partial<Record<Name, string>> = {};
  const arrived = new Set<Name>();
  const bothArrived = deferred();
  const claims: Partial<Record<Name, Record<string, unknown>>> = {};
  const claimsSettled = deferred();
  const published = deferred();
  const winnerHandedOff = deferred<string>();
  const leadHandoffSent = deferred();
  const loserDone = deferred<string>();
  const loserReads: string[] = [];
  const childRequests: Record<Name, number> = { alpha: 0, beta: 0 };
  let winner: Name | undefined;
  const other = (name: Name): Name => (name === "alpha" ? "beta" : "alpha");

  async function child(name: Name, body: Record<string, unknown>, sent: string): Promise<ModelStep> {
    childRequests[name] += 1;
    const step = childRequests[name];
    const results = toolResults(body);
    if (step === 1) {
      arrived.add(name);
      if (arrived.size === 2) bothArrived.resolve();
      await bothArrived.promise;
      return { toolCall: { name: "TeamBoard", arguments: { action: "claim", card_id: cardId, revision: 1, as: name } } };
    }
    if (step === 2) {
      claims[name] = parseTeamResult(results.at(-1)!) as Record<string, unknown>;
      if (claims.alpha && claims.beta) claimsSettled.resolve();
      await claimsSettled.promise;
      if (claims[name]!.ok === true) {
        winner = name;
        return {
          toolCall: {
            name: "TeamBoard",
            arguments: {
              action: "handoff",
              card_id: cardId,
              revision: 2,
              as: name,
              to: other(name),
              summary: HANDOFF_SUMMARY,
              done: ["reproduced the failure"],
              remaining: ["fix the race in the fixture"],
              files: ["test/flaky.test.ts"],
            },
          },
        };
      }
      return { toolCall: { name: "TeamChannel", arguments: { action: "subscribe", channel: "#build", as: name } } };
    }
    if (name === winner) {
      winnerHandedOff.resolve(results.at(-1)!);
      return { text: "Handed off." };
    }
    // The loser.
    if (step === 3) {
      await winnerHandedOff.promise;
      return { toolCall: { name: "TeamChannel", arguments: { action: "read", channel: `@${name}`, as: name } } };
    }
    if (step === 4) {
      loserReads.push(results.at(-1)!);
      await published.promise;
      return { toolCall: { name: "TeamChannel", arguments: { action: "read", channel: "#build", as: name } } };
    }
    if (step === 5) {
      loserReads.push(results.at(-1)!);
      // Stay in this request until the lead has handed the card to this agent directly.
      await leadHandoffSent.promise;
      return { toolCall: { name: "TeamChannel", arguments: { action: "read", channel: "#build", as: name } } };
    }
    if (step === 6) loserReads.push(results.at(-1)!);
    if (sent.includes(LEAD_HANDOFF)) loserDone.resolve(sent);
    return { text: "Loser finished." };
  }

  const leadResults: string[][] = [];
  const model = await startFakeModel(async (body) => {
    const sent = JSON.stringify(messagesOf(body));
    if (!sent.includes(LEAD_PROMPT)) {
      const name = NAMES.find((candidate) => sent.includes(`TEAMMATE ${candidate}.`));
      if (name) return child(name, body, sent);
      return { text: "Unexpected request." };
    }
    const results = toolResults(body);
    leadResults.push(results);
    switch (results.length) {
      case 0:
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Fix the flaky test", detail: "test/flaky.test.ts fails 1 in 5" } } };
      case 1:
        cardId = (parseTeamResult(results[0]!) as { card: { id: string } }).card.id;
        return spawn("alpha");
      case 2:
        agentIds.alpha = /agentId: (agent_[\w-]+)/u.exec(results[1]!)?.[1];
        return spawn("beta");
      case 3:
        agentIds.beta = /agentId: (agent_[\w-]+)/u.exec(results[2]!)?.[1];
        await claimsSettled.promise;
        return { toolCall: { name: "TeamChannel", arguments: { action: "publish", channel: "#build", body: SIGNAL } } };
      case 4:
        published.resolve();
        await winnerHandedOff.promise;
        return { toolCall: { name: "TeamBoard", arguments: { action: "get", card_id: cardId } } };
      case 5: {
        const card = (parseTeamResult(results[4]!) as { card: { revision: number } }).card;
        return {
          toolCall: {
            name: "TeamBoard",
            arguments: {
              action: "handoff",
              card_id: cardId,
              revision: card.revision,
              to: agentIds[other(winner!)]!,
              summary: LEAD_HANDOFF,
            },
          },
        };
      }
      case 6:
        leadHandoffSent.resolve();
        await loserDone.promise;
        return { text: "Team done." };
      default:
        return { text: "Team done." };
    }
  });

  function spawn(name: Name): ModelStep {
    return {
      toolCall: {
        name: "Agent",
        arguments: {
          description: `Teammate ${name}`,
          prompt: `TEAMMATE ${name}. Claim card ${cardId} on the team board and work on it.`,
          subagent_type: "general-purpose",
          run_in_background: true,
        },
      },
    };
  }

  const home = await createIsolatedHome(model.port, { contextWindow: 200_000, promptProfile: "full" });
  try {
    const result = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", LEAD_PROMPT], {
      env: home.env,
      cwd: home.workspace,
      timeoutMs: 120_000,
    });
    assert.equal(result.code, 0, result.stderr);
    assert.match(result.stdout, /Team done\./u);
    assert.ok(winner, "one teammate won the claim");
    const loser = other(winner);

    // Exactly one claim won; the other was refused by the fold, not by timing luck.
    assert.equal(claims[winner]!.ok, true, JSON.stringify(claims));
    assert.equal(claims[loser]!.ok, false, JSON.stringify(claims));
    assert.ok(
      ["stale_revision", "assigned_to_other"].includes((claims[loser]!.rejected as { reason: string }).reason),
      JSON.stringify(claims[loser]),
    );

    // The winner's hand-off was accepted and reached the loser's durable mailbox.
    assert.equal((parseTeamResult(await winnerHandedOff.promise) as { ok: boolean }).ok, true);
    const mailbox = loserReads[0]!;
    assert.match(mailbox, new RegExp(HANDOFF_SUMMARY, "u"));
    assert.match(mailbox, /reproduced the failure/u);
    assert.match(mailbox, /test\/flaky\.test\.ts/u);
    // The channel message was read once, marked as untrusted, and not delivered again.
    assert.match(loserReads[1]!, new RegExp(SIGNAL, "u"));
    assert.match(loserReads[1]!, /untrusted/iu);
    assert.match(loserReads[2]!, /"count":0/u);
    assert.doesNotMatch(loserReads[2]!, new RegExp(SIGNAL, "u"));
    // The lead's hand-off to the running agent was delivered into its turn.
    assert.match(leadResults[6]![5]!, /"delivered":"(steered|queued)"/u);
    assert.ok((await loserDone.promise).includes(LEAD_HANDOFF));

    // The board on disk is the fold of the log.
    const { state } = await readHomeTeamBoard(home);
    assert.equal(state.cards.length, 1);
    const card = state.cards[0]!;
    assert.equal(card.assignee, agentIds[loser]);
    assert.deepEqual(
      card.handoffs.map((handoff) => [handoff.from, handoff.to]),
      [
        [winner, loser],
        ["lead", agentIds[loser]],
      ],
    );
    assert.equal(card.revision, 4);
    const rejectedClaims = [...state.outcomes.values()].filter((outcome) => !outcome.applied);
    assert.equal(rejectedClaims.length, 1, "only the losing claim was rejected");

    // A new CLI run reads the same board.
    let listed = "";
    const second = await startFakeModel(async (body) => {
      const results = toolResults(body);
      if (results.length === 0) return { toolCall: { name: "TeamBoard", arguments: { action: "list" } } };
      listed = results[0]!;
      return { text: "Listed." };
    });
    try {
      // Point the same home at the second model server.
      const providerFile = home.env.ORVLET_PERSONAL_PROVIDER_CONFIG_FILE!;
      const text = await readFile(providerFile, "utf8");
      await writeFile(providerFile, text.replaceAll(`127.0.0.1:${model.port}`, `127.0.0.1:${second.port}`));
      const again = await runCli(["exec", "--cwd", home.workspace, "--mode", "yolo", "List the team board"], {
        env: home.env,
        cwd: home.workspace,
        timeoutMs: 60_000,
      });
      assert.equal(again.code, 0, again.stderr);
      const cards = (parseTeamResult(listed) as { cards: Array<{ id: string; handoffs: unknown[] }> }).cards;
      assert.equal(cards.length, 1);
      assert.equal(cards[0]!.id, cardId);
      assert.equal(cards[0]!.handoffs.length, 2);
    } finally {
      await second.close();
    }
  } finally {
    bothArrived.resolve();
    claimsSettled.resolve();
    published.resolve();
    winnerHandedOff.resolve("{}");
    leadHandoffSent.resolve();
    loserDone.resolve("");
    await model.close();
    await home.cleanup();
  }
});
