// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-denied-action-retry.test.ts
// One fresh retry of a user-denied action (specs/denied-action-retry.md) through the real protocol
// agent over stdio and a scripted model on 127.0.0.1. A denied command runs zero times; one admitted
// retry runs it exactly once under a fresh call id without a second prompt; a changed digest, a stale
// log epoch, a second retry, a retry while a turn runs, Stop at the retry's secret-file prompt, a replaced
// turn and any retry after a restart run nothing.
import assert from "node:assert/strict";
import { readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, requestText, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

type Pending = { interactionId: string; payload: { kind: string; toolCallId?: string; options: Array<{ optionId: string; kind?: string }> } };
type Row = Record<string, unknown> & { userDenied?: { retryActionDigest?: string; retriedAs?: string } };

function pending(host: FakeHost, sessionId: string): Pending[] {
  let value: unknown = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire as { frame?: { payload?: Record<string, unknown> } }).frame?.payload;
    if (!payload) continue;
    const snapshot = payload.snapshot as Record<string, unknown> | undefined;
    if (payload.kind === "snapshot" && snapshot && "pendingInteractions" in snapshot) value = snapshot.pendingInteractions;
    for (const delta of (payload.deltas ?? []) as Array<{ op?: string; patch?: Record<string, unknown> }>) {
      if (delta.op === "state.updated" && delta.patch && "pendingInteractions" in delta.patch) value = delta.patch.pendingInteractions;
    }
  }
  return value as Pending[];
}

async function denyPending(host: FakeHost, sessionId: string, toolCallId: string): Promise<void> {
  const find = () => pending(host, sessionId).find((entry) => entry.payload.kind === "permission" && entry.payload.toolCallId === toolCallId);
  await host.waitFor(() => find() !== undefined, 30_000, `the approval of ${toolCallId}`);
  const approval = find()!;
  const deny = approval.payload.options.find((option) => option.optionId === "deny" || option.kind === "deny");
  assert.ok(deny, JSON.stringify(approval.payload.options));
  const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: deny.optionId } });
  assert.equal(answered.status, "accepted", JSON.stringify(answered));
}

const toolRow = (host: FakeHost, sessionId: string, toolCallId: string): Row | undefined =>
  host.rows(sessionId).find((row) => row.kind === "toolCall" && row.toolCallId === toolCallId) as Row | undefined;

async function runs(marker: string): Promise<number> {
  try {
    return (await readFile(marker, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

function retry(host: FakeHost, sessionId: string, row: Row, actionDigest: string, baseLogEpoch = host.casBase(sessionId).baseLogEpoch) {
  return host.command(
    "retryDeniedToolCall",
    sessionId,
    { target: { rowId: row.rowId, entityId: row.toolCallId }, actionDigest },
    { baseLogEpoch },
  );
}

test("a denied command runs once after one approved retry and never otherwise", { timeout: 180_000 }, async () => {
  const modelSeen: string[] = [];
  let marker = "";
  const cues = ["Slow reply", "Retry once: Bash", "Append the second marker", "Append the marker"];
  const respond = (body: Record<string, unknown>): ModelStep => {
    modelSeen.push(requestText(body));
    // The latest user cue decides the step; earlier turns stay in the history.
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    let start = 0;
    messages.forEach((message, index) => {
      if (message.role === "user" && cues.some((cue) => JSON.stringify(message.content ?? "").includes(cue))) start = index;
    });
    const sent = JSON.stringify(messages.slice(start));
    const toolResults = messages.slice(start).filter((message) => message.role === "tool").length;
    if (sent.includes("Slow reply")) return { text: "slow done", streamDelaysMs: Array.from({ length: 9 }, () => 300) };
    if (sent.includes("Retry once: Bash")) return { text: "Retried." };
    if (sent.includes("Append the second marker") && toolResults === 0) return { toolCall: { name: "Bash", arguments: { command: `echo second >> ${marker}`, description: "Append second" } } };
    if (sent.includes("Append the marker") && toolResults === 0) return { toolCall: { name: "Bash", arguments: { command: `echo run >> ${marker}`, description: "Append marker" } } };
    return { text: "Okay, not now." };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port);
  marker = join(home.workspace, "marker.txt");
  const start = () => {
    const host = new FakeHost();
    host.heldServerRequestMethods.add("interaction/requestPermission");
    const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
    return { host, stop: async () => { host.input.end(); await agent.catch(() => undefined); } };
  };
  let sessionId = "";
  let secondDenied: Row | undefined;
  try {
  const first = start();
  try {
    const host = first.host;
    sessionId = ((await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } })).result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);

    await host.command("sendText", sessionId, { text: "Append the marker" });
    await denyPending(host, sessionId, "call_1");
    await host.waitForAnswer(sessionId, "Okay, not now.", 30_000);
    assert.equal(await runs(marker), 0, "the denied command did not run");
    const denied = toolRow(host, sessionId, "call_1")!;
    const digest = denied.userDenied?.retryActionDigest;
    assert.match(digest ?? "", /^[0-9a-f]{64}$/u, JSON.stringify(denied));

    const changed = await retry(host, sessionId, denied, "0".repeat(64));
    assert.equal(changed.status, "failed", JSON.stringify(changed));
    assert.equal(changed.reasonCode, "guard.retryUnavailable");
    const staleEpoch = await retry(host, sessionId, denied, digest!, "earlier-run");
    assert.equal(staleEpoch.status, "stale", JSON.stringify(staleEpoch));
    assert.equal(staleEpoch.reasonCode, "proto.staleLogEpoch");
    assert.equal(await runs(marker), 0, "refused retries ran nothing");

    const requestsBefore = modelSeen.length;
    const accepted = await retry(host, sessionId, denied, digest!);
    assert.equal(accepted.status, "accepted", JSON.stringify(accepted));
    await host.waitForAnswer(sessionId, "Retried.", 30_000);
    assert.equal(await runs(marker), 1, "exactly one run");
    const retried = toolRow(host, sessionId, "call_1")!;
    const retryId = retried.userDenied?.retriedAs ?? "";
    assert.match(retryId, /^retry_/u, JSON.stringify(retried));
    const retryRow = toolRow(host, sessionId, retryId);
    assert.ok(retryRow, "the retry is its own row");
    assert.equal(retryRow.status, "success", JSON.stringify(retryRow));
    assert.equal(pending(host, sessionId).length, 0, "the one retry approval answered the ordinary prompt");
    assert.ok(modelSeen.slice(requestsBefore).every((sent) => !sent.includes("Retry once") || sent.includes("Result of Bash")), "the model was asked only after the retry ran");

    const again = await retry(host, sessionId, retried, digest!);
    assert.equal(again.status, "stale", JSON.stringify(again));
    assert.equal(again.reasonCode, "guard.retryUnavailable");
    assert.equal(await runs(marker), 1, "a second retry ran nothing");

    // A second denial, retried while another turn runs: refused, nothing runs.
    await host.command("sendText", sessionId, { text: "Append the second marker" });
    await denyPending(host, sessionId, "call_2");
    await host.waitForAnswer(sessionId, "Okay, not now.", 30_000);
    secondDenied = toolRow(host, sessionId, "call_2")!;
    await host.command("sendText", sessionId, { text: "Slow reply" });
    await host.waitFor(() => host.control(sessionId)?.phase === "running", 10_000, "the slow turn");
    const busy = await retry(host, sessionId, secondDenied, secondDenied.userDenied!.retryActionDigest!);
    assert.equal(busy.status, "failed", JSON.stringify(busy));
    assert.equal(busy.reasonCode, "activeTurn");
    await host.waitForAnswer(sessionId, "slow done", 30_000);
    assert.equal(await runs(marker), 1, "the busy retry ran nothing");
  } finally {
    await first.stop();
  }

  // A restarted agent offers and accepts no retry.
  const second = start();
  try {
    const host = second.host;
    await host.subscribe(sessionId);
    await host.waitFor(() => toolRow(host, sessionId, "call_2") !== undefined, 15_000, "the hydrated rows");
    const hydrated = toolRow(host, sessionId, "call_2")!;
    assert.equal(hydrated.userDenied, undefined, JSON.stringify(hydrated));
    const oldEpoch = await host.command(
      "retryDeniedToolCall",
      sessionId,
      { target: { rowId: secondDenied!.rowId, entityId: "call_2" }, actionDigest: secondDenied!.userDenied!.retryActionDigest },
      { baseLogEpoch: "previous-process" },
    );
    assert.equal(oldEpoch.status, "stale", JSON.stringify(oldEpoch));
    const currentEpoch = await retry(host, sessionId, hydrated, secondDenied!.userDenied!.retryActionDigest!);
    assert.equal(currentEpoch.status, "stale", JSON.stringify(currentEpoch));
    assert.equal(currentEpoch.reasonCode, "guard.retryUnavailable");
    assert.equal(await runs(marker), 1, "nothing ran after the restart");
    assert.ok(!(await readFile(marker, "utf8")).includes("second"));
  } finally {
    await second.stop();
  }
  } finally {
    await model.close();
    await home.cleanup();
  }
});

async function pendingCallId(host: FakeHost, sessionId: string, prefix: string): Promise<string> {
  const find = () =>
    pending(host, sessionId).find((entry) => entry.payload.kind === "permission" && entry.payload.toolCallId?.startsWith(prefix));
  await host.waitFor(() => find() !== undefined, 30_000, `an approval of a ${prefix} call`);
  return find()!.payload.toolCallId!;
}

test("Stop during a retry and a replaced turn run the denied action zero times", { timeout: 180_000 }, async () => {
  let secretFile = "";
  const modelSeen: string[] = [];
  let marker = "";
  const cues = ["Retry once: Read", "Read the env file", "Append the third marker", "Never mind"];
  const respond = (body: Record<string, unknown>): ModelStep => {
    modelSeen.push(requestText(body));
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    let start = 0;
    messages.forEach((message, index) => {
      if (message.role === "user" && cues.some((cue) => JSON.stringify(message.content ?? "").includes(cue))) start = index;
    });
    const sent = JSON.stringify(messages.slice(start));
    const toolResults = messages.slice(start).filter((message) => message.role === "tool").length;
    if (sent.includes("Retry once: Read")) return { text: "Retried." };
    if (sent.includes("Read the env file") && toolResults === 0) return { toolCall: { name: "Read", arguments: { file_path: secretFile } } };
    if (sent.includes("Append the third marker") && toolResults === 0) return { toolCall: { name: "Bash", arguments: { command: `echo third >> ${marker}`, description: "Append third" } } };
    return { text: "Okay, not now." };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port);
  secretFile = join(home.workspace, ".env");
  await writeFile(secretFile, "TOKEN=row892-fixture-secret\n");
  marker = join(home.workspace, "marker.txt");
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  try {
    const sessionId = ((await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } })).result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);

    // Stop: the retried secret-file read meets its special prompt again; Stop cancels it.
    await host.command("sendText", sessionId, { text: "Read the env file" });
    const readCall = await pendingCallId(host, sessionId, "call_");
    await denyPending(host, sessionId, readCall);
    await host.waitForAnswer(sessionId, "Okay, not now.", 30_000);
    const deniedRead = toolRow(host, sessionId, readCall)!;
    const readDigest = deniedRead.userDenied?.retryActionDigest;
    assert.ok(readDigest, JSON.stringify(deniedRead));
    const admitted = await retry(host, sessionId, deniedRead, readDigest);
    assert.equal(admitted.status, "accepted", JSON.stringify(admitted));
    const retryCall = await pendingCallId(host, sessionId, "retry_");
    const stopped = await host.command("stop", sessionId, {});
    assert.equal(stopped.status, "accepted", JSON.stringify(stopped));
    await host.waitFor(() => host.control(sessionId)?.phase !== "running" && pending(host, sessionId).length === 0, 30_000, "the stopped retry turn");
    assert.ok(!modelSeen.some((sent) => sent.includes("row892-fixture-secret")), "Stop ran nothing: the secret never reached the model");
    assert.notEqual(toolRow(host, sessionId, retryCall)?.status, "success");
    const used = await retry(host, sessionId, toolRow(host, sessionId, readCall)!, readDigest);
    assert.equal(used.status, "stale", JSON.stringify(used));

    // Replacement: editing the turn removes the denied row; its retry is stale and runs nothing.
    await host.command("sendText", sessionId, { text: "Append the third marker" });
    const bashCall = await pendingCallId(host, sessionId, "call_");
    await denyPending(host, sessionId, bashCall);
    await host.waitFor(
      () => host.control(sessionId)?.phase !== "running" && Boolean(toolRow(host, sessionId, bashCall)?.userDenied?.retryActionDigest),
      30_000,
      "the denied third marker",
    );
    const deniedBash = toolRow(host, sessionId, bashCall)!;
    const userRow = host
      .rows(sessionId)
      .findLast((row) => row.kind === "userInput" && JSON.stringify(row).includes("Append the third marker"))!;
    const edited = await host.command(
      "editUserQuery",
      sessionId,
      { target: { rowId: userRow.rowId, entityId: userRow.entityId }, newText: "Never mind" },
      host.casBase(sessionId),
    );
    assert.equal(edited.status, "accepted", JSON.stringify(edited));
    await host.waitFor(() => toolRow(host, sessionId, bashCall) === undefined, 30_000, "the replaced turn");
    await host.waitFor(() => host.control(sessionId)?.phase !== "running", 30_000, "the edited turn");
    const replaced = await retry(host, sessionId, deniedBash, deniedBash.userDenied!.retryActionDigest!);
    assert.equal(replaced.status, "stale", JSON.stringify(replaced));
    assert.equal(await runs(marker), 0, "the replaced turn's action ran nothing");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});
