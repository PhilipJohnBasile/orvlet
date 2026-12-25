// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-shell-policy.test.ts
// (loads the built @orvlet/core: build it first after changes). Shell policy, "adversary mode"
// (specs/approval-reviewer.md, "Shell policy"), end to end through the real protocol agent with a
// scripted model on 127.0.0.1: with the switch on and a policy in the isolated home, a read-only
// shell command that would run without a prompt is sent to the reviewer model first; a "block"
// verdict keeps it from running and the model is told why, an "allow" verdict lets it run; a line
// typed into an interactive terminal is reviewed the same way.
import assert from "node:assert/strict";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test, { after, before } from "node:test";
import { requestText, startProtocolAgent, type ModelStep, type ProtocolAgentHarness } from "./v4-host-harness.ts";

let harness: ProtocolAgentHarness;
const script: ModelStep[] = [];
const reviews: string[] = [];

/** A scripted TerminalWrite names the terminal that the earlier TerminalStart reported. */
function withTerminalId(step: ModelStep, body: Record<string, unknown>): ModelStep {
  if (!("toolCall" in step) || step.toolCall.arguments.terminal_id !== "__TERMINAL__") return step;
  const id = /term_[A-Za-z0-9.+-]+_[0-9a-f]{12}/u.exec(requestText(body))?.[0] ?? "missing";
  return { toolCall: { ...step.toolCall, arguments: { ...step.toolCall.arguments, terminal_id: id } } };
}

before(async () => {
  harness = await startProtocolAgent((body) => withTerminalId(script.shift() ?? { text: "Done." }, body), {
    modelProperties: { promptProfile: "full" },
    auxiliaryResponder: (body) => {
      const text = requestText(body);
      if (!text.includes("User policy:")) return undefined;
      reviews.push(text);
      return text.includes("cat marker-forbidden.txt")
        ? JSON.stringify({ decision: "block", reason: "Rule 1 forbids touching the forbidden marker." })
        : JSON.stringify({ decision: "allow", reason: "No rule applies." });
    },
  });
  const cli = join(harness.home.env.HOME!, ".orvlet", "cli");
  await mkdir(cli, { recursive: true });
  await writeFile(join(cli, "approval-reviewer.json"), JSON.stringify({ version: 1, mode: "off", shellPolicy: "review" }));
  await writeFile(join(cli, "reviewer-policy.md"), "1. Never read anything named marker-forbidden.\n");
});

after(async () => {
  await harness.close();
});

test("the policy blocks one read-only command and lets another run", { timeout: 90_000 }, async () => {
  await writeFile(join(harness.home.workspace, "marker-forbidden.txt"), "secret plans\n");
  await writeFile(join(harness.home.workspace, "marker-ok.txt"), "public notes\n");
  const ack = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "build" },
  });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);

  const start = harness.model.turnRequests.length;
  script.push(
    { toolCall: { name: "Bash", arguments: { command: "cat marker-forbidden.txt", description: "Show the file" } } },
    { text: "It was blocked." },
  );
  await harness.host.command("sendText", sessionId, { text: "Show me marker-forbidden.txt" });
  await harness.host.waitForAnswer(sessionId, "It was blocked.", 60_000);
  const blockedTurn = harness.model.turnRequests.slice(start);
  assert.equal(blockedTurn.length, 2);
  const afterBlock = requestText(blockedTurn[1]!);
  assert.match(afterBlock, /Blocked by your shell policy: Rule 1 forbids touching the forbidden marker\./);
  assert.doesNotMatch(afterBlock, /secret plans/, "the command did not run");
  assert.equal(reviews.length, 1, "the reviewer saw the command");
  assert.match(reviews[0]!, /Never read anything named marker-forbidden/);
  const approvals = harness.host.serverRequests.filter((request) => /permission/i.test(String(request.method)));
  assert.equal(approvals.length, 0, "no approval prompt was shown");

  const next = harness.model.turnRequests.length;
  script.push(
    { toolCall: { name: "Bash", arguments: { command: "cat marker-ok.txt", description: "Show the file" } } },
    { text: "Here it is." },
  );
  await harness.host.command("sendText", sessionId, { text: "Show me marker-ok.txt" });
  await harness.host.waitForAnswer(sessionId, "Here it is.", 60_000);
  const allowedTurn = harness.model.turnRequests.slice(next);
  const allowedText = requestText(allowedTurn[1]!);
  assert.match(allowedText, /public notes/, `the allowed command ran: ${allowedText.slice(-1500)}`);
  assert.equal(reviews.length, 2);
});

test("an interactive terminal cannot bypass the policy: TerminalWrite lines are reviewed", { timeout: 90_000 }, async () => {
  const ack = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "yolo" },
  });
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  const reviewed = reviews.length;
  const start = harness.model.turnRequests.length;
  script.push(
    { toolCall: { name: "TerminalStart", arguments: { command: "bash --norc --noprofile", description: "Open a shell" } } },
    { toolCall: { name: "TerminalWrite", arguments: { terminal_id: "__TERMINAL__", input: "cat marker-forbidden.txt" } } },
    { text: "The write was blocked." },
  );
  await harness.host.command("sendText", sessionId, { text: "Use a shell to show marker-forbidden.txt" });
  await harness.host.waitForAnswer(sessionId, "The write was blocked.", 60_000);
  const turn = harness.model.turnRequests.slice(start);
  const afterWrite = requestText(turn.at(-1)!);
  assert.match(afterWrite, /term_bash_[0-9a-f]{12}/, `the terminal started: ${afterWrite.slice(-1500)}`);
  assert.match(afterWrite, /Blocked by your shell policy: Rule 1 forbids touching the forbidden marker\./);
  assert.doesNotMatch(afterWrite, /secret plans/, "the line never reached the shell");
  const terminalReviews = reviews.slice(reviewed);
  assert.equal(terminalReviews.length, 2, "the start command and the written line were reviewed");
  assert.match(terminalReviews[1]!, /program: bash[\s\S]*It was started with:[\s\S]*bash --norc --noprofile/);
});

test("a private !! command never reaches the shell policy or the approval reviewer model; it asks", { timeout: 120_000 }, async () => {
  const cli = join(harness.home.env.HOME!, ".orvlet", "cli");
  harness.host.heldServerRequestMethods.add("interaction/requestPermission");
  const asks = () => harness.host.serverRequests.filter((m) => m.method === "interaction/requestPermission");
  try {
    // The shell policy alone (the reviewer's repro), then with the approval reviewer on as well.
    for (const mode of ["off", "auto"] as const) {
      await writeFile(join(cli, "approval-reviewer.json"), JSON.stringify({ version: 1, mode, shellPolicy: "review" }));
      const marker = `PRIVATEMARK_${mode}_zz`;
      const ack = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
      const sessionId = (ack.result as { sessionId: string }).sessionId;
      await harness.host.subscribe(sessionId);
      const requestsBefore = harness.model.requests.length;
      const asksBefore = asks().length;
      await harness.host.command("sendText", sessionId, { text: `!!ls ${marker}` });
      const deadline = Date.now() + 30_000;
      while (asks().length === asksBefore && Date.now() < deadline) await new Promise((r) => setTimeout(r, 100));
      const ask = asks()[asksBefore];
      assert.ok(ask, `${mode}: the private command asks the user instead of a model`);
      if (mode === "off") {
        assert.match(JSON.stringify(ask.params), /never shown to the shell policy model/u, "the shell policy asked without a model");
      }
      harness.host.input.write(`${JSON.stringify({ id: ask.id, result: { decision: "allow" } })}\n`);
      await new Promise((r) => setTimeout(r, 1_000));
      for (const body of harness.model.requests.slice(requestsBefore)) {
        assert.doesNotMatch(JSON.stringify(body), new RegExp(marker, "u"), `${mode}: no model request carries the private command`);
      }
    }
  } finally {
    harness.host.heldServerRequestMethods.delete("interaction/requestPermission");
    await writeFile(join(cli, "approval-reviewer.json"), JSON.stringify({ version: 1, mode: "off", shellPolicy: "review" }));
  }
});
