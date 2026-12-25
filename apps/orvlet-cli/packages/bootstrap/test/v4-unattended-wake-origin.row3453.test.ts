// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-unattended-wake-origin.row3453.test.ts
// (loads the built @orvlet/core). Row 3453, "Turns the runtime starts itself" and "Subagents and workflow
// actors keep the origin of the turn that started them" (specs/dec-2026-audit-council-upgrades.md), end to
// end through the real protocol agent with a scripted model on 127.0.0.1 in an isolated home, on a task
// stored in Full access:
// - a person's turn starts a background command; when it finishes, the wake-up turn runs a command
//   without asking (it stays interactive);
// - a scheduled turn starts one; the wake-up turn asks before its command, `git push` is refused by the
//   push/merge/tag lock, and the run's record shows a second scheduled-run notice;
// - a subagent of the person's turn runs its command without asking (it keeps the turn's Full access);
// - a subagent of a scheduled turn asks first.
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

async function answer(host: FakeHost, sessionId: string, kind: "allow" | "deny"): Promise<void> {
  await host.waitFor(() => pending(host, sessionId).length > 0, 30_000, "an approval request");
  const approval = pending(host, sessionId)[0]!;
  // Allow once only: a remembered allow would answer the later requests this test expects.
  const option = approval.payload.options.find((candidate) => (kind === "allow" ? /^allow(Once)?$/u : /deny|reject/u).test(candidate.kind ?? candidate.optionId)) ??
    approval.payload.options.find((candidate) => candidate.optionId === kind);
  assert.ok(option, JSON.stringify(approval.payload.options));
  if (process.env.ROW3453_DEBUG) console.log("options", JSON.stringify(approval.payload.options), "chose", option.optionId);
  const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: option.optionId } });
  assert.equal(answered.status, "accepted", JSON.stringify(answered));
  await host.waitFor(() => pending(host, sessionId).length === 0, 30_000, "the approval to close");
}

async function lines(file: string): Promise<number> {
  try {
    return (await readFile(file, "utf8")).split("\n").filter(Boolean).length;
  } catch {
    return 0;
  }
}

const textOf = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));

test("wake-ups and subagents keep the origin of the turn they come from", { timeout: 240_000 }, async () => {
  let marker = "";
  /** The last tool result each wake-up saw before its final answer, by cue. */
  const wakeResults = new Map<string, string[]>();
  const respond = (body: Record<string, unknown>): ModelStep => {
    const messages = (body.messages ?? []) as Array<{ role: string; content?: unknown }>;
    const users = messages.map((message, index) => ({ message, index })).filter(({ message }) => message.role === "user" && /WK-\d+/u.test(textOf(message.content)));
    const firstUser = textOf(users[0]?.message.content);
    const last = users.at(-1);
    if (!last) return { text: "Nothing to do." };
    const text = textOf(last.message.content);
    const cue = /WK-(\d+)/u.exec(text)![1]!;
    const after = messages.slice(last.index + 1).filter((message) => message.role === "tool");
    // A subagent: its own conversation starts from the Agent prompt.
    if (/SUBTASK WK-/u.test(firstUser) && !/Start WK-/u.test(firstUser)) {
      const subCue = /WK-(\d+)/u.exec(firstUser)![1]!;
      if (after.length === 0) return { toolCall: { name: "Bash", arguments: { command: `echo sub >> ${marker}-${subCue}`, description: `Mark ${subCue}` } } };
      return { text: `Sub done ${subCue}.` };
    }
    if (/Start WK-/u.test(text)) {
      if (/with a subagent/u.test(text)) {
        if (after.length === 0) return { toolCall: { name: "Agent", arguments: { description: `Helper ${cue}`, prompt: `SUBTASK WK-${cue}: mark the file.`, subagent_type: "general-purpose" } } };
        return { text: `Parent ${cue}.` };
      }
      if (after.length === 0) return { toolCall: { name: "Bash", arguments: { command: `sleep 2; echo bgout-${cue}`, description: `Background WK-${cue}`, run_in_background: true } } };
      return { text: `Started ${cue}.` };
    }
    // The wake-up: the stored notice of the finished background command.
    if (after.length === 0) return { toolCall: { name: "Bash", arguments: { command: `echo wake >> ${marker}-${cue}`, description: `Wake ${cue}` } } };
    if (after.length === 1 && cue === "2") {
      return { toolCall: { name: "Bash", arguments: { command: "git push origin HEAD:refs/heads/row3453-probe", description: "Push" } } };
    }
    wakeResults.set(cue, after.map((message) => textOf(message.content)));
    return { text: `Woke ${cue}.` };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  marker = join(home.workspace, "marker");
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  host.serverResponders.set(orvletProtocolMethods.automationList, () => ({ automations: [] }));
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  const notices = (sessionId: string) =>
    host.rows(sessionId).filter((row) => row.kind === "timelineMarker" && (row.marker as { type?: string } | undefined)?.type === "unattendedFullAccess")
      .map((row) => (row.marker as { origin: string }).origin);
  try {
    const sessionId = ((await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" } })).result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);

    // 1. A person's turn: the background command and its wake-up both run without asking.
    await host.command("sendText", sessionId, { text: "Start WK-1 in the background" });
    await host.waitForAnswer(sessionId, "Started 1.", 30_000);
    await host.waitForAnswer(sessionId, "Woke 1.", 30_000);
    assert.equal(await lines(`${marker}-1`), 1, "the interactive wake-up ran its command");
    assert.equal(pending(host, sessionId).length, 0, "nothing asked in the interactive turns");
    assert.deepEqual(notices(sessionId), []);

    // 2. A scheduled turn (its background `sleep; echo` is read-only and needs no approval): the
    // wake-up asks before its write (denied), and its git push is refused by the lock without asking.
    await host.command("sendText", sessionId, { text: "Start WK-2 in the background", automationId: "automation-row3453-wake" });
    await host.waitForAnswer(sessionId, "Started 2.", 30_000);
    await answer(host, sessionId, "deny");
    await host.waitForAnswer(sessionId, "Woke 2.", 30_000);
    assert.equal(await lines(`${marker}-2`), 0, "the wake-up asked first and its denied command did not run");
    const pushResult = wakeResults.get("2")?.[1] ?? "";
    assert.match(pushResult, /push/iu, `the push was refused: ${pushResult.slice(0, 300)}`);
    assert.doesNotMatch(pushResult, /row3453-probe ->|Everything up-to-date/u);
    assert.deepEqual(notices(sessionId), ["routine-cron", "routine-cron"], "the scheduled turn and its wake-up each show the notice");

    // 3. A subagent of a person's turn keeps the turn's Full access.
    await host.command("sendText", sessionId, { text: "Start WK-3 with a subagent" });
    await host.waitForAnswer(sessionId, "Parent 3.", 60_000);
    assert.equal(await lines(`${marker}-3`), 1, "the subagent ran its command without asking");
    assert.equal(pending(host, sessionId).length, 0);

    // 4. A subagent of a scheduled turn asks first.
    await host.command("sendText", sessionId, { text: "Start WK-5 with a subagent", automationId: "automation-row3453-sub" });
    await answer(host, sessionId, "deny");
    await host.waitForAnswer(sessionId, "Parent 5.", 60_000);
    assert.equal(await lines(`${marker}-5`), 0, "the subagent of the scheduled turn asked and its denied command did not run");
  } catch (error) {
    if (process.env.ROW3453_DEBUG) {
      console.log("marker-2 lines", await lines(`${marker}-2`), [...wakeResults.entries()]);
      for (const body of model.turnRequests.slice(-6)) console.log(JSON.stringify((body.messages as unknown[]).slice(-3)).slice(0, 1500));
    }
    throw error;
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
    await home.cleanup();
  }
});
