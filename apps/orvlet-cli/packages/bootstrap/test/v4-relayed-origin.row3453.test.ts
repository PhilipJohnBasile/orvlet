// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-relayed-origin.row3453.test.ts
// (loads the built @orvlet/core). Row 3453, "Remote entry points" (specs/dec-2026-audit-council-upgrades.md),
// end to end through the real protocol agent with a scripted model on 127.0.0.1 in an isolated home: a new
// task in Full access whose first message is relayed (`firstInput.turnOrigin`, as the phone, messaging
// channels and the MCP bridge send it) asks before its command and refuses git push, and a command the Host
// marks remote as a whole (`envelope.turnOrigin`, as the web connection sends it) does the same; a plain
// first message on the same kind of task runs without asking.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { orvletProtocolMethods } from "@orvlet/shared/orvlet-protocol";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

type Pending = { interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } };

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
  return ((value ?? []) as Pending[]).filter((entry) => entry.payload.kind === "permission");
}

async function deny(host: FakeHost, sessionId: string): Promise<void> {
  await host.waitFor(() => pending(host, sessionId).length > 0, 30_000, "an approval request");
  const approval = pending(host, sessionId)[0]!;
  const option = approval.payload.options.find((candidate) => (candidate.kind ?? candidate.optionId) === "deny");
  assert.ok(option, JSON.stringify(approval.payload.options));
  const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: option.optionId } });
  assert.equal(answered.status, "accepted", JSON.stringify(answered));
}

async function lines(file: string): Promise<number> {
  try {
    return (await readFile(file, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

test("relayed first messages and web commands are remote turns", { timeout: 180_000 }, async () => {
  let marker = "";
  const results = new Map<string, string[]>();
  const respond = (body: Record<string, unknown>): ModelStep => {
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    let start = 0;
    messages.forEach((message, index) => {
      if (message.role === "user" && JSON.stringify(message.content ?? "").includes("RO-")) start = index;
    });
    const cue = /RO-(\d+)/u.exec(JSON.stringify(messages[start]?.content ?? ""))?.[1] ?? "0";
    const tools = messages.slice(start).filter((message) => message.role === "tool").map((message) => JSON.stringify(message.content ?? ""));
    if (tools.length === 0) return { toolCall: { name: "Bash", arguments: { command: `echo run >> ${marker}-${cue}`, description: `Mark ${cue}` } } };
    if (tools.length === 1 && cue !== "1") return { toolCall: { name: "Bash", arguments: { command: "git push origin HEAD:refs/heads/row3453-probe", description: "Push" } } };
    results.set(cue, tools);
    return { text: `Done ${cue}.` };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port);
  marker = join(home.workspace, "marker");
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  host.serverResponders.set(orvletProtocolMethods.automationList, () => ({ automations: [] }));
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  const notices = (sessionId: string) =>
    host.rows(sessionId).filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string } | undefined)?.type === "unattendedFullAccess")
      .map((row) => (row.marker as { origin: string }).origin);
  const create = async (text: string, extra: { firstInput?: Record<string, unknown>; envelope?: Record<string, unknown> } = {}) => {
    const created = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" }, firstInput: { text, ...extra.firstInput } }, extra.envelope);
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    return sessionId;
  };
  try {
    // A plain first message in Full access runs without asking.
    const plain = await create("RO-1 plain");
    await host.waitForAnswer(plain, "Done 1.", 30_000);
    assert.equal(await lines(`${marker}-1`), 1);
    assert.deepEqual(notices(plain), []);

    // A relayed first message (phone, messaging channel, MCP bridge) asks, and its push is refused.
    const relayed = await create("RO-2 relayed", { firstInput: { turnOrigin: "remote-bridge" } });
    await deny(host, relayed);
    await host.waitForAnswer(relayed, "Done 2.", 30_000);
    assert.equal(await lines(`${marker}-2`), 0, "asked first; denied");
    assert.match(results.get("2")?.[1] ?? "", /remote-bridge\) blocked shell command attempting git push/u);
    assert.deepEqual(notices(relayed), ["remote-bridge"]);

    // A web connection's command (the Host marks the envelope): the new task's first turn, then a follow-up.
    const web = await create("RO-3 from the web", { envelope: { turnOrigin: "remote-bridge" } });
    await deny(host, web);
    await host.waitForAnswer(web, "Done 3.", 30_000);
    assert.equal(await lines(`${marker}-3`), 0);
    assert.match(results.get("3")?.[1] ?? "", /blocked shell command attempting git push/u);
    await host.command("sendText", web, { text: "RO-4 web follow-up" }, { turnOrigin: "remote-bridge" });
    await deny(host, web);
    await host.waitForAnswer(web, "Done 4.", 30_000);
    assert.equal(await lines(`${marker}-4`), 0);
    assert.deepEqual(notices(web), ["remote-bridge", "remote-bridge"]);
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});
