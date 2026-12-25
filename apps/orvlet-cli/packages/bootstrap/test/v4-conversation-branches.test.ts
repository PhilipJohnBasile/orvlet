// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-conversation-branches.test.ts
// Conversation branches through the real protocol agent (fake desktop Host, scripted model on
// 127.0.0.1, isolated home): the /side and /btw side chat (createSelectionSideSession) answers with
// the parent's context without adding anything to the parent; editUserQuery rewrites the latest or
// an earlier prompt and drops the later turns; forkAssistant creates a new conversation that ends at the
// chosen answer and leaves the original intact.
import assert from "node:assert/strict";
import test, { after, before } from "node:test";
import { startProtocolAgent, requestText, type ProtocolAgentHarness } from "./v4-host-harness.ts";

function lastUserText(body: Record<string, unknown>): string {
  const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
  const user = messages.filter((message) => message.role === "user").at(-1);
  const content = typeof user?.content === "string" ? user.content : JSON.stringify(user?.content ?? "");
  return /\[\[(\w+)\]\]/u.exec(content)?.[1] ?? "unknown";
}

let harness: ProtocolAgentHarness;

before(async () => {
  // Every prompt in these tests carries a [[TOKEN]]; the model answers "Answer TOKEN".
  harness = await startProtocolAgent((body) => ({ text: `Answer ${lastUserText(body)}` }));
});

after(async () => {
  await harness.close();
});

async function newSession(): Promise<string> {
  const ack = await harness.host.command("createSession", null, {
    workspaceId: harness.home.workspace,
    config: { mode: "build" },
  });
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const sessionId = (ack.result as { sessionId: string }).sessionId;
  await harness.host.subscribe(sessionId);
  return sessionId;
}

async function ask(sessionId: string, token: string): Promise<void> {
  const sent = await harness.host.command("sendText", sessionId, { text: `Question [[${token}]]` });
  assert.equal(sent.status, "accepted", JSON.stringify(sent));
  await harness.host.waitForAnswer(sessionId, `Answer ${token}`);
}

function texts(sessionId: string): string[] {
  return harness.host
    .rows(sessionId)
    .filter((row) => row.kind === "userInput" || row.kind === "assistantText")
    .map((row) => String(row.text));
}

function requestsSince(start: number): Record<string, unknown>[] {
  return harness.model.turnRequests.slice(start);
}

test("a side chat sees the parent conversation, and the parent never sees the side chat", { timeout: 60_000 }, async () => {
  const parent = await newSession();
  await ask(parent, "PARENTONE");

  const start = harness.model.turnRequests.length;
  const created = await harness.host.command("createSelectionSideSession", parent, {
    firstInput: { text: "Side question [[SIDEBTW]]" },
  });
  assert.equal(created.status, "accepted", JSON.stringify(created));
  const side = (created.result as { sessionId: string }).sessionId;
  assert.notEqual(side, parent);
  await harness.host.subscribe(side);
  await harness.host.waitForAnswer(side, "Answer SIDEBTW");

  // The side chat's model request carries the parent's conversation plus the side question.
  const sideRequest = requestText(requestsSince(start).find((body) => requestText(body).includes("SIDEBTW"))!);
  assert.match(sideRequest, /PARENTONE/u);
  assert.match(sideRequest, /Answer PARENTONE/u);

  // The parent's transcript is unchanged, and its next turn does not include the side question.
  assert.deepEqual(texts(parent), ["Question [[PARENTONE]]", "Answer PARENTONE"]);
  const beforeNext = harness.model.turnRequests.length;
  await ask(parent, "PARENTTWO");
  const next = requestText(requestsSince(beforeNext).at(-1)!);
  assert.match(next, /PARENTONE/u);
  assert.doesNotMatch(next, /SIDEBTW/u);
  assert.deepEqual(texts(parent), [
    "Question [[PARENTONE]]",
    "Answer PARENTONE",
    "Question [[PARENTTWO]]",
    "Answer PARENTTWO",
  ]);
});

test("editing the latest prompt replaces that turn", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  await ask(sessionId, "EDITONE");
  await ask(sessionId, "EDITTWO");
  const userRow = (token: string) =>
    harness.host.rows(sessionId).find((row) => row.kind === "userInput" && String(row.text).includes(token))!;

  const latest = userRow("EDITTWO");
  assert.equal((latest.actions as { canEdit?: boolean } | undefined)?.canEdit, true);
  const start = harness.model.turnRequests.length;
  const ack = await harness.host.command(
    "editUserQuery",
    sessionId,
    { target: { rowId: latest.rowId, entityId: latest.entityId }, newText: "Question [[EDITNEW]]" },
    harness.host.casBase(sessionId),
  );
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await harness.host.waitForAnswer(sessionId, "Answer EDITNEW");
  // The edited turn replaced the old one; the earlier turn stays.
  assert.deepEqual(texts(sessionId), ["Question [[EDITONE]]", "Answer EDITONE", "Question [[EDITNEW]]", "Answer EDITNEW"]);
  // The model saw the earlier turn and the rewritten prompt, not the replaced one.
  const sent = requestText(requestsSince(start).at(-1)!);
  assert.match(sent, /EDITONE/u);
  assert.match(sent, /EDITNEW/u);
  assert.doesNotMatch(sent, /EDITTWO/u);
});

test("editing an earlier prompt in place drops every later turn", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  await ask(sessionId, "FIRSTQ");
  await ask(sessionId, "SECONDQ");
  await ask(sessionId, "THIRDQ");
  const userRow = (token: string) =>
    harness.host.rows(sessionId).find((row) => row.kind === "userInput" && String(row.text).includes(token))!;

  // Every finished prompt offers Edit while the task is idle (specs/conversation-actions.md).
  for (const token of ["FIRSTQ", "SECONDQ", "THIRDQ"]) {
    assert.equal((userRow(token).actions as { canEdit?: boolean } | undefined)?.canEdit, true, token);
  }
  const second = userRow("SECONDQ");
  const third = userRow("THIRDQ");
  const start = harness.model.turnRequests.length;
  // As the app does before an earlier-prompt edit: keep a copy by forking at the latest answer, then
  // edit with the same base revision (the fork does not change the original).
  const base = harness.host.casBase(sessionId);
  const latestAnswer = harness.host
    .rows(sessionId)
    .filter((row) => row.kind === "assistantText" && (row.actions as { canFork?: boolean } | undefined)?.canFork === true)
    .at(-1)!;
  const copy = await harness.host.command("forkAssistant", sessionId, { target: { rowId: latestAnswer.rowId, entityId: latestAnswer.entityId } }, base);
  assert.equal(copy.status, "accepted", JSON.stringify(copy));
  const copyId = (copy.result as { sessionId: string }).sessionId;
  const ack = await harness.host.command(
    "editUserQuery",
    sessionId,
    { target: { rowId: second.rowId, entityId: second.entityId }, newText: "Question [[REWRITTEN]]" },
    base,
  );
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  await harness.host.waitForAnswer(sessionId, "Answer REWRITTEN");
  // The rewritten prompt took the second turn's place; the third turn is gone, the first stays.
  assert.deepEqual(texts(sessionId), ["Question [[FIRSTQ]]", "Answer FIRSTQ", "Question [[REWRITTEN]]", "Answer REWRITTEN"]);
  // The copy still holds every original turn.
  await harness.host.subscribe(copyId);
  await harness.host.waitFor(() => texts(copyId).includes("Answer THIRDQ"), 10_000, "the copy's turns");
  assert.deepEqual(texts(copyId), [
    "Question [[FIRSTQ]]",
    "Answer FIRSTQ",
    "Question [[SECONDQ]]",
    "Answer SECONDQ",
    "Question [[THIRDQ]]",
    "Answer THIRDQ",
  ]);
  const sent = requestText(requestsSince(start).at(-1)!);
  assert.match(sent, /FIRSTQ/u);
  assert.match(sent, /REWRITTEN/u);
  assert.doesNotMatch(sent, /SECONDQ|THIRDQ/u, "the dropped turns never reach the model again");
  // The next prompt continues from the rewritten turn.
  await ask(sessionId, "AFTEREDIT");
  const next = requestText(harness.model.turnRequests.at(-1)!);
  assert.match(next, /REWRITTEN/u);
  assert.doesNotMatch(next, /THIRDQ/u);

  // The removed third prompt's own row target is stale now and is refused, and so is a row id that
  // never existed.
  for (const target of [
    { rowId: third.rowId, entityId: third.entityId },
    { rowId: 999_999, entityId: "missing" },
  ]) {
    const refused = await harness.host.command("editUserQuery", sessionId, { target, newText: "Question [[NOPE]]" }, harness.host.casBase(sessionId));
    assert.notEqual(refused.status, "accepted", JSON.stringify(refused));
  }
  assert.equal(harness.model.turnRequests.some((body) => requestText(body).includes("NOPE")), false);
});

test("forking at an answer creates a new conversation ending there and keeps the original", { timeout: 60_000 }, async () => {
  const sessionId = await newSession();
  await ask(sessionId, "FORKONE");
  await ask(sessionId, "FORKTWO");
  const firstAnswer = harness.host
    .rows(sessionId)
    .find((row) => row.kind === "assistantText" && row.text === "Answer FORKONE")!;
  const ack = await harness.host.command(
    "forkAssistant",
    sessionId,
    { target: { rowId: firstAnswer.rowId, entityId: firstAnswer.entityId } },
    harness.host.casBase(sessionId),
  );
  assert.equal(ack.status, "accepted", JSON.stringify(ack));
  const forked = (ack.result as { sessionId: string }).sessionId;
  assert.ok(forked && forked !== sessionId, JSON.stringify(ack));
  await harness.host.subscribe(forked);
  await harness.host.waitFor(() => texts(forked).length >= 2, 10_000, "the forked transcript");
  assert.deepEqual(texts(forked), ["Question [[FORKONE]]", "Answer FORKONE"]);

  // The branch continues on its own: its next request has FORKONE but not FORKTWO.
  const start = harness.model.turnRequests.length;
  await ask(forked, "FORKBRANCH");
  const sent = requestText(requestsSince(start).at(-1)!);
  assert.match(sent, /FORKONE/u);
  assert.doesNotMatch(sent, /FORKTWO/u);
  assert.deepEqual(texts(sessionId), [
    "Question [[FORKONE]]",
    "Answer FORKONE",
    "Question [[FORKTWO]]",
    "Answer FORKTWO",
  ]);
});
