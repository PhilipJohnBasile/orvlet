// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-unattended-full-access.row3453.test.ts
// (loads the built @orvlet/core). Row 3453, "No Full access in an unattended turn"
// (specs/dec-2026-audit-council-upgrades.md), end to end through the real protocol agent with a scripted
// model on 127.0.0.1 in an isolated home. A task stored in Full access runs a command without asking in an
// interactive turn; a scheduled turn (automationId) and a remote message (turnOrigin remote-bridge) on the
// same task ask first instead, the transcript shows the durable notice, the task keeps Full access, and the
// next interactive turn again runs without asking.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { orvletProtocolMethods } from "@orvlet/shared/orvlet-protocol";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

type Pending = { interactionId: string; payload: { kind: string; toolCallId?: string; mode?: string; options: Array<{ optionId: string; kind?: string }> } };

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
  return (value ?? []) as Pending[];
}

async function answerPending(host: FakeHost, sessionId: string, kind: "allow" | "deny"): Promise<Pending> {
  const find = () => pending(host, sessionId).find((entry) => entry.payload.kind === "permission");
  await host.waitFor(() => find() !== undefined, 30_000, "an approval request");
  const approval = find()!;
  const option =
    approval.payload.options.find((candidate) => candidate.optionId === kind || candidate.kind === kind) ??
    approval.payload.options.find((candidate) => (kind === "allow" ? /allow/u : /deny|reject/u).test(`${candidate.optionId} ${candidate.kind ?? ""}`));
  assert.ok(option, JSON.stringify(approval.payload.options));
  const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: option.optionId } });
  assert.equal(answered.status, "accepted", JSON.stringify(answered));
  return approval;
}

async function lines(file: string): Promise<number> {
  try {
    return (await readFile(file, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

test("a task in Full access asks first in scheduled and remote turns and keeps its mode", { timeout: 180_000 }, async () => {
  let marker = "";
  const respond = (body: Record<string, unknown>): ModelStep => {
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    let start = 0;
    messages.forEach((message, index) => {
      if (message.role === "user" && JSON.stringify(message.content ?? "").includes("UFA-")) start = index;
    });
    const cue = /UFA-(\d+)/u.exec(JSON.stringify(messages[start]?.content ?? ""))?.[1] ?? "0";
    const toolResults = messages.slice(start).filter((message) => message.role === "tool").length;
    if (toolResults === 0) return { toolCall: { name: "Bash", arguments: { command: `echo run >> ${marker}-${cue}`, description: `Mark ${cue}` } } };
    return { text: `Done ${cue}.` };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port);
  marker = join(home.workspace, "marker");
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  // The Host's automation list (the run's budget is read from it): no automations, no budget.
  host.serverResponders.set(orvletProtocolMethods.automationList, () => ({ automations: [] }));
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  let restartedHost: FakeHost | undefined;
  let restarted: ReturnType<typeof runOrvletProtocolAgent> | undefined;
  const notices = (sessionId: string) =>
    host.rows(sessionId).filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string } | undefined)?.type === "unattendedFullAccess")
      .map((row) => row.marker as { origin: string; storedMode: string; summary: string });
  try {
    const sessionId = ((await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } })).result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);

    // Interactive control: Full access runs the command without asking.
    await host.command("sendText", sessionId, { text: "UFA-1 interactive" });
    await host.waitForAnswer(sessionId, "Done 1.", 30_000);
    assert.equal(await lines(`${marker}-1`), 1, "the interactive turn ran the command");
    assert.equal(pending(host, sessionId).length, 0);
    assert.deepEqual(notices(sessionId), []);

    // A scheduled turn on the same task: asked first; denied, so it never ran.
    await host.command("sendText", sessionId, { text: "UFA-2 scheduled", automationId: "automation-row3453" });
    await answerPending(host, sessionId, "deny");
    await host.waitForAnswer(sessionId, "Done 2.", 30_000);
    assert.equal(await lines(`${marker}-2`), 0, "the scheduled turn's denied command did not run");
    assert.deepEqual(notices(sessionId).map((notice) => notice.origin), ["routine-cron"]);
    assert.equal(notices(sessionId)[0]?.storedMode, "yolo");
    assert.equal(
      notices(sessionId)[0]?.summary,
      "Full access does not run unattended. This scheduled run used Ask before changes; the saved mode is unchanged.",
    );

    // A remote message: asked first; allowed, so it ran once.
    await host.command("sendText", sessionId, { text: "UFA-3 remote", turnOrigin: "remote-bridge" });
    await answerPending(host, sessionId, "allow");
    await host.waitForAnswer(sessionId, "Done 3.", 30_000);
    assert.equal(await lines(`${marker}-3`), 1, "the approved remote command ran once");
    assert.deepEqual(notices(sessionId).map((notice) => notice.origin), ["routine-cron", "remote-bridge"]);
    assert.match(notices(sessionId)[1]?.summary ?? "", /This remote message used Ask before changes/u);

    // The stored mode was not rewritten: the next interactive turn runs without asking.
    await host.command("sendText", sessionId, { text: "UFA-4 interactive again" });
    await host.waitForAnswer(sessionId, "Done 4.", 30_000);
    assert.equal(await lines(`${marker}-4`), 1);
    assert.equal(notices(sessionId).length, 2, "no notice for the interactive turn");

    // The run's record keeps the notices: a new agent process on the same home shows both after a restart.
    host.input.end();
    await agent.catch(() => undefined);
    restartedHost = new FakeHost();
    restartedHost.serverResponders.set(orvletProtocolMethods.automationList, () => ({ automations: [] }));
    restarted = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: restartedHost.input, output: restartedHost.output, presentationSurface: "orvlet_desktop", version: "test" });
    await restartedHost.subscribe(sessionId);
    const after = restartedHost.rows(sessionId)
      .filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string } | undefined)?.type === "unattendedFullAccess")
      .map((row) => (row.marker as { origin: string }).origin);
    assert.deepEqual(after, ["routine-cron", "remote-bridge"], "both notices are read back after the restart");
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    restartedHost?.input.end();
    await restarted?.catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});
