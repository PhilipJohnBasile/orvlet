// Row 3105 (specs/external-agents.md, "Question extension method"): production v4 command admission,
// runtime, ACP stdio and SQLite shutdown/reopen with a synthetic `_x.ai/ask_user_question` peer.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { ACP_ELICITATION_SESSION_ENTRY_TYPE } from "@orvlet/contracts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost } from "./v4-host-harness.ts";

const peer = fileURLToPath(new URL("./fixtures/acp-xai-question.row3105.mjs", import.meta.url));
const APPROACH = "Strict schemas (Recommended)";

async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (true) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function pending(host: FakeHost, sessionId: string): Array<any> {
  let result: Array<any> = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire.frame as any)?.payload;
    if (payload?.kind === "snapshot") result = payload.snapshot.pendingInteractions;
    for (const delta of payload?.deltas ?? []) {
      if (delta.op === "state.updated" && delta.patch?.pendingInteractions) result = delta.patch.pendingInteractions;
    }
  }
  return result;
}
const question = (items: Array<any>) => items.find((item) => item.payload.toolName === "AcpElicitation");

async function setup(behavior: string) {
  const home = await createAcpHome(1);
  const logPath = join(home.home, "peer.jsonl");
  await writeFile(join(home.home, ".orvlet/cli/external-agents.json"), JSON.stringify({ version: 1, agents: [{ id: "xai-peer", title: "Question peer", command: process.execPath, args: [peer, logPath, behavior] }] }));
  const wire = async () => (await readFile(logPath, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
  const start = () => {
    const host = new FakeHost();
    host.heldServerRequestMethods.add("interaction/requestPermission");
    const run = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
    return { host, run };
  };
  return { home, wire, start };
}
const responses = (lines: Array<any>) => lines.filter((item) => !item.method && typeof item.id === "string" && item.id.startsWith("xai-question-"));

for (const behavior of ["wrapped", "bare"] as const) {
  test(`${behavior} x.ai question: same panel, validated answer returns to the agent, nothing before it`, { timeout: 90_000 }, async () => {
    const { home, wire, start } = await setup(behavior);
    const current = start();
    try {
      const created = await current.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" }, externalAgent: { id: "xai-peer", worktree: false } });
      const sessionId = (created.result as any).sessionId;
      await current.host.subscribe(sessionId);
      await current.host.command("sendText", sessionId, { text: "Plan it" });
      const shown = question(await until(() => pending(current.host, sessionId), (items) => Boolean(question(items))));
      assert.equal(shown.payload.kind, "userInput");
      const form = shown.payload.mcpElicitation;
      assert.equal(form.source, "agent");
      assert.equal(form.presentation, "askUserQuestion");
      assert.equal(form.serverName, "Question peer");
      assert.deepEqual(form.fields.map((field: any) => [field.name, field.kind, field.title, field.required]), [
        ["q1", "choice", "Which approach should the plan take?", true],
        ["q2", "multiChoice", "Which checks should run?", true],
        ["q3", "text", "Anything else?", true],
      ]);
      assert.equal(form.fields[0].options[0].value, APPROACH);
      assert.match(form.fields[0].options[0].label, /Favor precise contracts/u);
      // A resubscribe (window reload) re-projects the same live interaction; nothing was sent yet.
      await current.host.subscribe(sessionId);
      assert.equal(pending(current.host, sessionId).filter((item) => item.interactionId === shown.interactionId).length, 1);
      assert.equal(responses(await wire()).length, 0, "an unanswered (or dismissed) question sends nothing");
      // A value the agent did not offer is refused at admission and never reaches the agent.
      const refused = await current.host.command("resolveInteraction", sessionId, { interactionId: shown.interactionId, answer: { action: "accept", content: { q1: "INVENTED", q2: ["Types"], q3: "x" } } });
      assert.equal(refused.status, "noop", JSON.stringify(refused));
      assert.equal((refused as any).reasonCode, "proto.interactionPending", "the live question stays answerable");
      assert.equal(responses(await wire()).length, 0);
      assert.ok(pending(current.host, sessionId).some((item) => item.interactionId === shown.interactionId));
      const blank = await current.host.command("resolveInteraction", sessionId, { interactionId: shown.interactionId,
        answer: { action: "accept", content: { q1: APPROACH, q2: ["Types"], q3: " \t\n " } } });
      assert.equal(blank.status, "noop", JSON.stringify(blank));
      assert.equal((blank as any).reasonCode, "proto.interactionPending");
      assert.equal(responses(await wire()).length, 0, "blank text never cancels or answers the request");
      assert.ok(pending(current.host, sessionId).some((item) => item.interactionId === shown.interactionId));
      await current.host.command("resolveInteraction", sessionId, { interactionId: shown.interactionId, answer: { action: "accept", content: { q1: APPROACH, q2: ["Types", "Tests"], q3: "Keep it small" } } });
      await current.host.waitForAnswer(sessionId, `outcome:accepted;answers:${JSON.stringify({ "Which approach should the plan take?": [APPROACH], "Which checks should run?": ["Types", "Tests"], "Anything else?": ["Other"] })};notes:Keep it small`, 20_000);
      const sent = responses(await wire());
      assert.equal(sent.length, 1, "answered exactly once");
      assert.doesNotMatch(JSON.stringify(await wire()), /INVENTED/u);
    } finally {
      current.host.input.end();
      await current.run.catch(() => undefined);
      await home.cleanup();
    }
  });
}

test("x.ai question Decline sends the extension's cancelled acknowledgement, not an answer", { timeout: 90_000 }, async () => {
  const { home, wire, start } = await setup("wrapped");
  const current = start();
  try {
    const created = await current.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" }, externalAgent: { id: "xai-peer", worktree: false } });
    const sessionId = (created.result as any).sessionId;
    await current.host.subscribe(sessionId);
    await current.host.command("sendText", sessionId, { text: "Plan it" });
    const shown = question(await until(() => pending(current.host, sessionId), (items) => Boolean(question(items))));
    await current.host.command("resolveInteraction", sessionId, { interactionId: shown.interactionId, answer: { action: "decline" } });
    await current.host.waitForAnswer(sessionId, "outcome:cancelled;answers:null;notes:-", 20_000);
    assert.deepEqual(responses(await wire()).map((item) => item.result), [{ outcome: "cancelled" }]);
    await until(() => pending(current.host, sessionId), (items) => !question(items));
  } finally {
    current.host.input.end();
    await current.run.catch(() => undefined);
    await home.cleanup();
  }
});

test("x.ai question survives a Host restart; only the reissued request is answerable", { timeout: 90_000 }, async () => {
  const { home, wire, start } = await setup("wrapped");
  let current = start();
  try {
    const created = await current.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" }, externalAgent: { id: "xai-peer", worktree: false } });
    const sessionId = (created.result as any).sessionId;
    await current.host.subscribe(sessionId);
    await current.host.command("sendText", sessionId, { text: "Plan it" });
    const old = question(await until(() => pending(current.host, sessionId), (items) => Boolean(question(items))));
    const oldPid = (await wire())[0].pid;
    current.host.input.end();
    await current.run;
    // The old process is gone; it can never receive a response.
    assert.equal(responses(await wire()).filter((item) => item.result?.outcome === "accepted").length, 0);
    current = start();
    await current.host.subscribe(sessionId);
    const recovered = await until(() => pending(current.host, sessionId), (items) => items.some((item) => item.interactionId === old.interactionId));
    assert.equal(recovered.find((item) => item.interactionId === old.interactionId).payload.mcpElicitation.recovery, "awaiting-reissue");
    await current.host.command("resolveInteraction", sessionId, { interactionId: old.interactionId, answer: { action: "accept", content: { q1: "UI flexibility", q2: ["Lint"], q3: "STALE" } } });
    assert.equal((await current.host.command("sendText", sessionId, { text: "Resume" })).status, "accepted");
    const fresh = await until(() => pending(current.host, sessionId), (items) => items.some((item) => item.payload.toolName === "AcpElicitation" && item.interactionId !== old.interactionId));
    assert.equal(fresh.some((item) => item.interactionId === old.interactionId), false, "the reissued question supersedes the retained panel");
    const freshId = question(fresh.filter((item) => item.interactionId !== old.interactionId)).interactionId;
    await current.host.command("resolveInteraction", sessionId, { interactionId: old.interactionId, answer: { action: "accept", content: { q1: "UI flexibility", q2: ["Lint"], q3: "STALE" } } });
    await current.host.command("resolveInteraction", sessionId, { interactionId: freshId, answer: { action: "accept", content: { q1: "UI flexibility", q2: ["Lint"], q3: "CURRENT" } } });
    await current.host.waitForAnswer(sessionId, `outcome:accepted;answers:${JSON.stringify({ "Which approach should the plan take?": ["UI flexibility"], "Which checks should run?": ["Lint"], "Anything else?": ["Other"] })};notes:CURRENT`, 20_000);
    const lines = await wire();
    const accepted = responses(lines).filter((item) => item.result?.outcome === "accepted");
    assert.equal(accepted.length, 1);
    assert.notEqual(accepted[0].pid, oldPid);
    assert.equal(accepted[0].id, `xai-question-${accepted[0].pid}`);
    assert.doesNotMatch(JSON.stringify(lines), /STALE/u);
    current.host.input.end();
    await current.run;
    const store = await SqliteSessionStore.openStartup({ dbPath: home.env.ORVLET_SESSION_DB_PATH! });
    try {
      const entries = (await store.sessionEntries({ sessionID: sessionId })).filter((entry) => entry.type === ACP_ELICITATION_SESSION_ENTRY_TYPE);
      assert.equal(entries.filter((entry) => (entry.data as any).pending).length, 0);
      assert.ok(entries.every((entry) => (entry.data as any).correlation?.toolCallId === "ask-user-question-tool-call-1"));
      assert.doesNotMatch(JSON.stringify(entries), /CURRENT|STALE/u, "answer values are never persisted");
    } finally { store.close(); }
  } finally {
    current.host.input.end();
    await current.run.catch(() => undefined);
    await home.cleanup();
  }
});
