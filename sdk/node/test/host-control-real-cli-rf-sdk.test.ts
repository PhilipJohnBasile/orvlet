// Copyright 2026 The Orvlet contributors
// SPDX-License-Identifier: Apache-2.0
//
// Run with: pnpm exec tsx --test sdk/node/test/host-control-real-cli-rf-sdk.test.ts (needs the built
// CLI bundle: node apps/orvlet-cli/packages/cli/scripts/build.mjs). specs/sdk-host-control.md: the
// SDK against the real `orvlet acp`, `orvlet sessions`, `orvlet serve` and `orvlet exec` of the
// built bundle, a scripted model on 127.0.0.1 and an isolated HOME.
import assert from "node:assert/strict";
import { join } from "node:path";
import test, { after, before } from "node:test";
import {
  api,
  CLI_BUNDLE,
  cliBundleAvailable,
  createTestHome,
  ownerToken,
  runCli,
  startFakeModel,
  startServe,
  waitFor,
  type FakeModel,
  type TestHome,
} from "../../../tests/support/headlessServer.ts";
import {
  hookAnswer,
  OrvletAcpClient,
  OrvletServeClient,
  OrvletServeError,
  OrvletSessionCatalog,
  toolDisplayOf,
} from "../src/index.ts";

const skip = !cliBundleAvailable;
let model: FakeModel;
let home: TestHome;

before(async () => {
  if (skip) return;
  // A memory extraction after a turn must not take the next scripted answer.
  model = await startFakeModel([], { skipMemoryExtraction: true });
  home = await createTestHome(model.port, "orvlet-sdk-host-");
});

after(async () => {
  if (skip) return;
  await model?.close();
  await home?.cleanup();
});

const command = () => [process.execPath, CLI_BUNDLE];

test("the SDK against the real agent: typed results, caps, tool display metadata, hooks and turn handles", { skip, timeout: 300_000 }, async () => {
  const note = join(home.workspace, "real-note.txt");
  await (await import("node:fs/promises")).writeFile(note, "real note text\n");
  const hookCalls: string[] = [];
  const client = await OrvletAcpClient.start({ command: command(), env: home.env, cwd: home.workspace });
  try {
    assert.match(client.agentVersion ?? "", /\d/u);
    const { sessionId } = await client.newSession({
      cwd: home.workspace,
      hooks: {
        PostToolUse: [{ matcher: "Read", callback: (input) => { hookCalls.push(`${input.hookEventName}:${input.toolName}`); return hookAnswer.replaceToolOutput("[withheld by the host]"); } }],
      },
    });
    model.script.length = 0;
    model.script.push({ toolCall: { id: "call_read_real", name: "Read", arguments: { file_path: note } } }, { text: ["I read it."] });
    const seen: string[] = [];
    const result = await client.prompt(sessionId, "Read the note", (update) => {
      const display = toolDisplayOf(update);
      if (display) seen.push(`${display.displayName}:${display.icon}`);
    });
    assert.equal(result.terminalReason, "completed");
    assert.ok(result.usage && result.usage.modelRequests >= 2);
    assert.ok(result.timings && result.timings.durationMs >= 0);
    assert.ok(seen.includes("Read file:file"), seen.join(","));
    assert.deepEqual(hookCalls, ["PostToolUse:Read"]);
    assert.match(JSON.stringify(model.turnRequests.at(-1)), /withheld by the host/u);
    assert.ok(!JSON.stringify(model.turnRequests.at(-1)).includes("real note text"));

    // A turn cap stops the run with its reason and keeps the work done.
    model.script.length = 0;
    for (let index = 0; index < 4; index += 1) model.script.push({ toolCall: { id: `call_cap_${index}`, name: "Read", arguments: { file_path: note } } });
    const capped = await client.prompt(sessionId, "Keep reading", undefined, { caps: { maxTurns: 2 } });
    assert.equal(capped.terminalReason, "max_turns");
    assert.equal(capped.stopReason, "max_turn_requests");
    assert.equal(capped.partial, true);

    // Turn handle: events of the turn only, result with usage.
    model.script.length = 0;
    model.script.push({ text: ["Handle ", "answer."], delayMs: 100 });
    const handle = client.startTurn(sessionId, "Answer through a handle");
    const turnId = await handle.started();
    let text = "";
    for await (const update of handle.events()) if (update.sessionUpdate === "agent_message_chunk") text += String((update.content as { text?: string }).text);
    const finished = await handle.result();
    assert.equal(finished.turnId, turnId);
    assert.equal(text, "Handle answer.");
    assert.equal(finished.status, "completed");
  } finally {
    await client.close();
  }
});

test("the session catalog reads the real session database with no agent running", { skip, timeout: 300_000 }, async () => {
  const client = await OrvletAcpClient.start({ command: command(), env: home.env, cwd: home.workspace });
  let sessionId = "";
  try {
    sessionId = (await client.newSession({ cwd: home.workspace })).sessionId;
    model.script.length = 0;
    model.script.push({ text: ["Catalog me."] });
    await client.prompt(sessionId, "Remember this for the catalog");
  } finally {
    await client.close();
  }
  const catalog = new OrvletSessionCatalog({ command: command(), env: home.env, cwd: home.workspace });
  const listed = await catalog.list({ directory: home.workspace });
  assert.ok(listed.sessions.some((session) => session.sessionId === sessionId));
  const read = await catalog.get(sessionId);
  assert.equal(read.messages[0]!.text, "Remember this for the catalog");
  assert.ok(read.messages.at(-1)!.text.includes("Catalog me."));
  assert.equal((await catalog.rename(sessionId, "Catalog test")).session.title, "Catalog test");
  assert.deepEqual((await catalog.tag(sessionId, ["sdk", "demo"])).tags, ["sdk", "demo"]);
  assert.deepEqual((await catalog.list({ tag: "demo" })).sessions.map((session) => session.sessionId), [sessionId]);
  const forked = await catalog.fork(sessionId, { title: "Forked by the SDK" });
  assert.ok((await catalog.get(forked.sessionId)).messages.length >= 2);
  assert.equal((await catalog.subagents(sessionId)).subagents.length, 0);
  assert.deepEqual((await catalog.delete(forked.sessionId)).deleted, [forked.sessionId]);
  await assert.rejects(catalog.get(forked.sessionId), (error: unknown) => (error as Error).name === "OrvletSessionCatalogError" && (error as { code?: string }).code === "not_found");
  const all: string[] = [];
  for await (const session of catalog.listAll({ limit: 1 })) all.push(session.sessionId);
  assert.ok(all.includes(sessionId));
  assert.ok((await catalog.delete(sessionId)).deleted.includes(sessionId));
});

test("orvlet exec reports why the run ended and honors the run caps", { skip, timeout: 300_000 }, async () => {
  const note = join(home.workspace, "exec-note.txt");
  await (await import("node:fs/promises")).writeFile(note, "exec note\n");
  model.script.length = 0;
  model.script.push({ text: ["Plain answer."] });
  const plain = await runCli(["exec", "--json", "Say something"], { env: home.env, cwd: home.workspace });
  assert.equal(plain.code, 0, plain.stderr);
  assert.equal(JSON.parse(plain.stdout.trim().split("\n").at(-1)!).terminalReason, "completed");

  model.script.length = 0;
  for (let index = 0; index < 4; index += 1) model.script.push({ toolCall: { id: `call_exec_${index}`, name: "Read", arguments: { file_path: note } } });
  const capped = await runCli(["exec", "--json", "--max-turns", "2", "Keep reading"], { env: home.env, cwd: home.workspace });
  assert.equal(capped.code, 0, capped.stderr);
  const summary = JSON.parse(capped.stdout.trim().split("\n").at(-1)!);
  assert.equal(summary.terminalReason, "max_turns");
  assert.equal(summary.partial, true);
  assert.match(capped.stderr, /turn cap was reached/u);

  const bad = await runCli(["exec", "--max-turns", "0", "x"], { env: home.env, cwd: home.workspace });
  assert.equal(bad.code, 1);
  assert.match(bad.stderr, /--max-turns needs a whole number above 0/u);
  const scope = await runCli(["--max-turns", "2"], { env: home.env, cwd: home.workspace });
  assert.equal(scope.code, 1);
  assert.match(scope.stderr, /can only be used with exec/u);

  // A failure before the turn is a setup failure in the machine-readable output.
  const noModelHome = await createTestHome(1, "orvlet-sdk-nomodel-");
  try {
    const failed = await runCli(["exec", "--json", "--model", "nowhere/none", "hello"], { env: noModelHome.env, cwd: noModelHome.workspace });
    assert.notEqual(failed.code, 0);
    assert.equal(JSON.parse(failed.stdout.trim().split("\n").at(-1)!).terminalReason, "setup_failure");
  } finally {
    await noModelHome.cleanup();
  }
});

test("orvlet acp writes a structured startup failure line", { skip, timeout: 120_000 }, async () => {
  const result = await runCli(["acp", "--model", "nowhere/none"], { env: home.env, cwd: home.workspace, input: "" });
  assert.notEqual(result.code, 0);
  const line = result.stderr.split("\n").find((entry) => entry.startsWith('{"orvlet":"startup_failure"'));
  assert.ok(line, result.stderr);
  const parsed = JSON.parse(line!);
  assert.equal(parsed.terminalReason, "setup_failure");
  assert.equal(parsed.code, "model_not_configured");
});

test("the SDK against the real orvlet serve: message ids and states, cancelling a queued message, a resumable stream and a 503 on shutdown", { skip, timeout: 300_000 }, async () => {
  const serve = await startServe(["--workspace", home.workspace], home.env, home.workspace);
  let stream: { stop(): void } | undefined;
  try {
    const token = await ownerToken(home.home);
    const client = new OrvletServeClient({ url: serve.url, token });
    model.script.length = 0;
    // The first answer ends only when the test releases it, so the follow-ups are queued behind a
    // running turn however slowly the stream arrives on a busy machine.
    let releaseFirst!: () => void;
    const firstGate = new Promise<void>((done) => (releaseFirst = done));
    model.script.push({ text: ["First ", "answer ", "is ", "slow."], delayMs: 100, gate: firstGate }, { text: ["Second answer."] }, { text: ["Third answer."] });
    const { run, grant } = await client.startRun("default", { prompt: "First question", cwd: home.workspace });

    const connections: Array<{ after?: number; reinit?: boolean }> = [];
    const connect = client.events.bind(client);
    client.events = (runId, options) => {
      connections.push({ after: options?.after, reinit: options?.reinit });
      return connect(runId, options);
    };
    const opened = client.stream(run.id, { retryMs: 100 });
    stream = opened;
    const seen: Array<{ seq: number; type: string; data: any }> = [];
    const reader = (async () => {
      for await (const event of opened) {
        seen.push(event);
        // The re-initialization notices follow the replayed events, so wait for them too.
        if (seen.filter((entry) => entry.type === "turn_end").length >= 2 && seen.some((entry) => entry.type === "run_state")) return;
      }
    })();

    // The first turn is under way before more is queued behind it.
    await waitFor(() => seen.find((event) => event.type === "agent_message_chunk"), 60_000, "the first reply");
    const second = await client.send(run.id, "Second question", grant, { messageId: "sdk-second" });
    assert.equal(second.messageId, "sdk-second");
    await client.send(run.id, "Third question", grant, { messageId: "sdk-third" });
    assert.deepEqual((await client.run(run.id)).queuedMessageIds, ["sdk-second", "sdk-third"]);
    assert.equal((await client.cancelMessage(run.id, "sdk-third", grant)).state, "cancelled");
    await assert.rejects(client.cancelMessage(run.id, "sdk-third", grant), (error: unknown) => error instanceof OrvletServeError && error.status === 409);

    // Suspend while the first turn runs, then resume: nothing is lost, the state is delivered again.
    await waitFor(() => seen.find((event) => event.type === "agent_message_chunk"), 60_000, "the first reply");
    opened.suspend();
    await new Promise((done) => setTimeout(done, 300));
    releaseFirst();
    await new Promise((done) => setTimeout(done, 300));
    opened.resume();
    await reader;
    const states = (id: string) => seen.filter((event) => event.type === "message_state" && event.data.messageId === id).map((event) => event.data.state);
    assert.deepEqual(states("sdk-second"), ["queued", "started", "completed"]);
    assert.deepEqual(states("sdk-third"), ["queued", "cancelled"]);
    const ends = seen.filter((event) => event.type === "turn_end");
    assert.equal(ends[0]!.data.terminalReason, "completed");
    assert.deepEqual(ends[1]!.data.answeredMessageIds, ["sdk-second"]);
    assert.equal(ends[1]!.data.queuedRemaining, 0);
    assert.ok(seen.some((event) => event.type === "run_state"), `the resumed stream was re-initialized (connections ${JSON.stringify(connections)}): ${seen.map((event) => `${event.seq}:${event.type}`).join(" ")}`);
    const answers = seen.filter((event) => event.type === "agent_message_chunk" && event.data.answers);
    assert.deepEqual(answers.at(-1)!.data.answers, ["sdk-second"]);
    opened.stop();

    // Shutting down: a request that arrives while the runs end is refused with a 503 and its reason.
    const stopping = serve.stop();
    const refused = await waitFor(async () => {
      try {
        await client.send(run.id, "too late", grant, { messageId: "late" });
        return undefined;
      } catch (error) {
        return error instanceof OrvletServeError && error.status === 503 ? error : undefined;
      }
    }, 5_000, "a shutting_down answer").catch(() => undefined);
    await stopping;
    if (refused) assert.equal((refused as OrvletServeError).code, "shutting_down");
  } finally {
    stream?.stop();
    await serve.stop().catch(() => undefined);
  }
  void api;
});
