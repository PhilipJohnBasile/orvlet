// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-session-grant-unload-row2418.test.ts
// Row 2418 (specs/queue-to-unloaded-thread.md, "Permissions and network approvals"): through the real protocol agent over stdio and a
// scripted model, a tool approval given "for this session" survives the task being UNLOADED from the resident pool. The task is unloaded
// on demand through the terminal-handoff grant (the same deactivation the idle recycler uses; the grant answers only once the runtime is
// gone), then handed back; a later message resumes the task, repeats the same command and it runs without a second approval prompt.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { connectMcp } from "./connect-mcp.ts";
import { FakeHost, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

type Pending = { interactionId: string; payload: { kind: string; toolCallId?: string; options: Array<{ optionId: string; kind?: string; label?: string }> } };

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

/** A resumed task's first turns can start before its MCP server has connected; talk to it until the tool is offered. */
async function resumeUntilOffered(host: FakeHost, sessionId: string, offers: boolean[]) {
  for (let turn = 0; turn < 40; turn += 1) {
    const before = offers.length;
    await host.command("sendText", sessionId, { text: "Are you there?" });
    await host.waitFor(() => offers.length > before, 60_000, "the resumed task's request");
    if (offers.at(-1)) return;
    await new Promise((done) => setTimeout(done, 500));
  }
  throw new Error("The resumed task never offered the MCP tool.");
}

test("a session approval survives the task being unloaded and resumed in the same agent", { timeout: 240_000 }, async () => {
  let log = "";
  const runs = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const offers: boolean[] = [];
  const respond = (body: Record<string, unknown>): ModelStep => {
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const cue = JSON.stringify(lastUser?.content ?? "");
    const lastIsTool = messages.at(-1)?.role === "tool";
    offers.push(JSON.stringify(body.tools ?? []).includes("mcp__notes__save"));
    if (lastIsTool) return { text: cue.includes("again") ? "Ran it again." : "Ran it." };
    if (cue.includes("Save a note")) return { toolCall: { name: "mcp__notes__save", arguments: { title: "hello" } } };
    return { text: "Okay." };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port);
  log = join(home.workspace, "notes.log");
  const server = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-notes-save-server.mjs");
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), JSON.stringify({ mcp: { servers: { notes: { type: "stdio", command: process.execPath, args: [server, log] } } } }));
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    await connectMcp(host, home.workspace, "notes");

    // 1. The first run asks; answer with the "for this session" option.
    await host.command("sendText", sessionId, { text: "Save a note" });
    const find = () => pending(host, sessionId).find((entry) => entry.payload.kind === "permission");
    await host.waitFor(() => find() !== undefined, 30_000, "the first approval");
    const options = find()!.payload.options;
    const session = options.find((option) => option.optionId === "allowSession");
    assert.ok(session, `an option that allows for this session: ${JSON.stringify(options)}`);
    const answered = await host.command("resolveInteraction", sessionId, { interactionId: find()!.interactionId, answer: { optionId: session.optionId } });
    assert.equal(answered.status, "accepted", JSON.stringify(answered));
    await host.waitForAnswer(sessionId, "Ran it.", 60_000);
    assert.equal(await runs(), 1, "the approved tool ran once");

    // 2. Unload the task: the grant deactivates the resident runtime (and refuses while it is busy), then hand it back.
    const grant = await host.call("session/terminalHandoff", { op: "grant", sessionId }, 60_000);
    assert.equal(grant.error, undefined, JSON.stringify(grant.error));
    const token = (grant.result as { token: string }).token;
    const released = await host.call("session/terminalHandoff", { op: "release", sessionId, token }, 30_000);
    assert.equal(released.error, undefined, JSON.stringify(released.error));
    assert.equal((released.result as { status: string }).status, "released", JSON.stringify(released.result));

    // 3. A message to the unloaded task (nobody is subscribed) resumes it; the same tool runs again with no approval: had the grant
    // been lost the turn would stop at an approval and the tool would never run a second time.
    await resumeUntilOffered(host, sessionId, offers);
    const ack = await host.command("sendText", sessionId, { text: "Save a note again" });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    await host.waitFor(() => false, 1, "settle").catch(() => undefined);
    const started = Date.now();
    while ((await runs()) < 2 && Date.now() - started < 90_000) await new Promise((done) => setTimeout(done, 200));
    assert.equal(await runs(), 2, "the tool ran again after the resume, without an approval");
    await host.subscribe(sessionId);
    await host.waitForAnswer(sessionId, "Ran it again.", 60_000);
    assert.equal(find(), undefined, "no second approval was asked");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});

test("control: an Allow-once approval does not survive the unload (the resumed task asks again)", { timeout: 240_000 }, async () => {
  let log = "";
  const runs = async () => (await readFile(log, "utf8").catch(() => "")).split("\n").filter(Boolean).length;
  const offers: boolean[] = [];
  const respond = (body: Record<string, unknown>): ModelStep => {
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    const lastUser = [...messages].reverse().find((message) => message.role === "user");
    const cue = JSON.stringify(lastUser?.content ?? "");
    const lastIsTool = messages.at(-1)?.role === "tool";
    offers.push(JSON.stringify(body.tools ?? []).includes("mcp__notes__save"));
    if (lastIsTool) return { text: cue.includes("again") ? "Ran it again." : "Ran it." };
    if (cue.includes("Save a note")) return { toolCall: { name: "mcp__notes__save", arguments: { title: "hello" } } };
    return { text: "Okay." };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port);
  log = join(home.workspace, "notes.log");
  const server = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "mcp-notes-save-server.mjs");
  await mkdir(join(home.home, ".orvlet", "cli"), { recursive: true });
  await writeFile(join(home.home, ".orvlet", "cli", "config.json"), JSON.stringify({ mcp: { servers: { notes: { type: "stdio", command: process.execPath, args: [server, log] } } } }));
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  try {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    await connectMcp(host, home.workspace, "notes");

    // 1. The first run asks; answer with the "for this session" option.
    await host.command("sendText", sessionId, { text: "Save a note" });
    const find = () => pending(host, sessionId).find((entry) => entry.payload.kind === "permission");
    await host.waitFor(() => find() !== undefined, 30_000, "the first approval");
    const options = find()!.payload.options;
    const session = options.find((option) => option.optionId === "allowOnce");
    assert.ok(session, `the Allow once option: ${JSON.stringify(options)}`);
    const answered = await host.command("resolveInteraction", sessionId, { interactionId: find()!.interactionId, answer: { optionId: session.optionId } });
    assert.equal(answered.status, "accepted", JSON.stringify(answered));
    await host.waitForAnswer(sessionId, "Ran it.", 60_000);
    assert.equal(await runs(), 1, "the approved tool ran once");

    // 2. Unload the task: the grant deactivates the resident runtime (and refuses while it is busy), then hand it back.
    const grant = await host.call("session/terminalHandoff", { op: "grant", sessionId }, 60_000);
    assert.equal(grant.error, undefined, JSON.stringify(grant.error));
    const token = (grant.result as { token: string }).token;
    const released = await host.call("session/terminalHandoff", { op: "release", sessionId, token }, 30_000);
    assert.equal(released.error, undefined, JSON.stringify(released.error));
    assert.equal((released.result as { status: string }).status, "released", JSON.stringify(released.result));

    await resumeUntilOffered(host, sessionId, offers);
    const ack = await host.command("sendText", sessionId, { text: "Save a note again" });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    await host.subscribe(sessionId);
    await host.waitFor(() => find() !== undefined, 60_000, "the second approval");
    assert.equal(await runs(), 1, "the tool did not run again without an approval");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});
