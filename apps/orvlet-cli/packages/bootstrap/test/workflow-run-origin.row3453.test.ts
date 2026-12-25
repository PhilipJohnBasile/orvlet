// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/workflow-run-origin.row3453.test.ts
// (loads the built @orvlet/core). Row 3453 (specs/dec-2026-audit-council-upgrades.md, "Subagents and
// workflow actors keep the origin of the turn that started them" and "The web connection"), end to end
// through the real protocol agent with a scripted model on 127.0.0.1 in an isolated home, on tasks in
// Full access with dynamic workflows on:
// - a person's turn starts a workflow and chooses Full access for its actors: the actor runs its
//   command without asking (an actor of a person's run is interactive);
// - a saved workflow started by a command marked `turnOrigin: "remote-bridge"` (what the web
//   connection sends): the actor's `git push` is refused by the push/merge/tag lock as a remote-bridge
//   turn, without asking;
// - the same saved workflow started from this Mac's own window: the actor asks before the push;
// - that run stopped and resumed by a remote-bridge command: the resumed actor's push is refused by
//   the lock as a remote-bridge turn.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { serializeSavedWorkflow } from "@orvlet/core";
import { WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID } from "@orvlet/shared";
import { orvletProtocolMethods } from "@orvlet/shared/orvlet-protocol";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost, startScriptedModel, type ModelStep } from "./v4-host-harness.ts";

type Pending = { interactionId: string; payload: { kind: string; toolName?: string; options: Array<{ optionId: string; kind?: string }> } };
type Message = { role: string; content?: unknown; tool_calls?: Array<{ function?: { name?: string } }> };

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

const textOf = (content: unknown) => (typeof content === "string" ? content : JSON.stringify(content ?? ""));
const toolNames = (body: Record<string, unknown>) => ((body.tools as Array<{ function?: { name?: string } }>) ?? []).map((tool) => tool.function?.name);
const PUSH = "git push origin HEAD:refs/heads/row3453-probe";

/** One actor, one command, one typed result. */
const script = (cue: string) => `
interface Done {
  /** What the command printed. */
  note: string;
}

phase("Work");
return await agent("worker", { system: "You are a worker.", tools: ["Bash"] }).ask<Done>("WORKER-${cue}: run the command");
`;

test("workflow actors take the origin of what started their run", { timeout: 300_000 }, async () => {
  let marker = "";
  /** Every Bash result each actor saw, by cue. */
  const results = new Map<string, string[]>();
  const respond = (body: Record<string, unknown>): ModelStep => {
    const messages = (body.messages ?? []) as Message[];
    const firstUser = textOf(messages.find((message) => message.role === "user" && /WORKER-|WF-/u.test(textOf(message.content)))?.content);
    const last = messages.at(-1);
    const worker = /WORKER-([A-Z])/u.exec(firstUser)?.[1];
    if (worker && !toolNames(body).includes("CreateWorkflow")) {
      const seen = results.get(worker) ?? [];
      if (last?.role === "tool") {
        const previous = messages.at(-2)?.tool_calls?.[0]?.function?.name;
        if (previous === "submit_result") return { text: "Submitted." };
        seen.push(textOf(last.content));
        results.set(worker, seen);
      }
      // A resumed actor tries again until the lock or a person answers.
      const settled = seen.some((result) => /Unattended turn|denied|rejected/iu.test(result)) || (worker === "A" && seen.length > 0);
      if (!settled && seen.length < 3) {
        const command = worker === "A" ? `echo actor >> ${marker}-A` : PUSH;
        return { toolCall: { name: "Bash", arguments: { command, description: `Worker ${worker}` } } };
      }
      return { toolCall: { name: "submit_result", arguments: { result: { note: seen.at(-1)?.slice(0, 200) ?? "" } } } };
    }
    const cue = /WF-([A-Z])/u.exec(firstUser)?.[1];
    if (last?.role === "user" && /SYSTEM NOTIFICATION/u.test(textOf(last.content))) return { text: `Workers finished.` };
    if (cue && last?.role === "tool") return { text: `Workflow ${cue} started.` };
    if (cue) return { toolCall: { name: "CreateWorkflow", arguments: { script: script(cue) } } };
    return { text: "Fixture title" };
  };
  const model = await startScriptedModel(respond);
  const home = await createAcpHome(model.port, undefined, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  marker = join(home.workspace, "marker");
  const workflows = join(home.workspace, ".orvlet", "workflows");
  await mkdir(workflows, { recursive: true });
  for (const cue of ["W", "D", "R"]) {
    await writeFile(join(workflows, `probe-${cue.toLowerCase()}.dwf.ts`), serializeSavedWorkflow({ description: `Probe ${cue}` }, script(cue)));
  }
  const host = new FakeHost();
  host.heldServerRequestMethods.add("interaction/requestPermission");
  host.serverResponders.set(orvletProtocolMethods.automationList, () => ({ automations: [] }));
  const agent = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
  const newTask = async () => {
    const ack = await host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "yolo" }, dynamicWorkflowEnabled: true });
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const sessionId = (ack.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    return sessionId;
  };
  const resolve = async (sessionId: string, optionId: (approval: Pending) => string) => {
    const approval = pending(host, sessionId)[0]!;
    const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: optionId(approval) } });
    assert.equal(answered.status, "accepted", JSON.stringify(answered));
    await host.waitFor(() => !pending(host, sessionId).some((entry) => entry.interactionId === approval.interactionId), 30_000, "the approval to close");
  };
  const deny = (approval: Pending) => approval.payload.options.find((option) => /deny|reject/u.test(option.kind ?? option.optionId))!.optionId;
  const settledFor = (cue: string) => (results.get(cue) ?? []).length > 0;
  try {
    // 1. A person's turn starts a workflow and chooses Full access for its actors.
    const personal = await newTask();
    await host.command("sendText", personal, { text: "Start WF-A" });
    await host.waitFor(() => pending(host, personal).length > 0, 60_000, "the workflow confirmation");
    const confirmation = pending(host, personal)[0]!;
    assert.ok(confirmation.payload.options.some((option) => option.optionId === WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID), JSON.stringify(confirmation.payload));
    await resolve(personal, () => WORKFLOW_ACTORS_FULL_ACCESS_PERMISSION_OPTION_ID);
    let asked = 0;
    await host.waitFor(() => {
      if (pending(host, personal).length > 0 && asked === 0) {
        asked += 1;
        void resolve(personal, deny);
      }
      return settledFor("A");
    }, 90_000, "the actor of the person's run");
    assert.equal(asked, 0, "the actor of the person's Full access run did not ask");
    assert.equal((await readFile(`${marker}-A`, "utf8").catch(() => "")).trim(), "actor", "its command ran");

    // 2. A saved workflow started by a remote-bridge command (what the web connection sends).
    const web = await newTask();
    const started = await host.command("startSavedWorkflow", web, { name: "probe-w" }, { turnOrigin: "remote-bridge" });
    assert.equal(started.status, "accepted", JSON.stringify(started));
    await host.waitFor(() => settledFor("W") || pending(host, web).length > 0, 90_000, "the web-started actor");
    assert.equal(pending(host, web).length, 0, "the lock refused the push before anything asked");
    assert.match(results.get("W")![0]!, /Unattended turn \(remote-bridge\) blocked/u);

    // 3. The same saved workflow started from this Mac's window: the actor asks before the push.
    const desk = await newTask();
    assert.equal((await host.command("startSavedWorkflow", desk, { name: "probe-d" })).status, "accepted");
    await host.waitFor(() => pending(host, desk).length > 0 || settledFor("D"), 90_000, "the desktop-started actor");
    assert.equal(pending(host, desk).length, 1, `the actor asked: ${results.get("D") ?? ""}`);
    await resolve(desk, deny);
    await host.waitFor(() => settledFor("D"), 60_000, "the denied push");
    assert.doesNotMatch(results.get("D")![0]!, /Unattended turn/u);

    // 4. A run started from the window, stopped, then resumed by a remote-bridge command.
    const resumed = await newTask();
    const run = await host.command("startSavedWorkflow", resumed, { name: "probe-r" });
    const runId = (run.result as { runId: string }).runId;
    await host.waitFor(() => pending(host, resumed).length > 0, 90_000, "the first attempt to ask");
    assert.equal((await host.command("cancelBackgroundWork", resumed, { workId: runId })).status, "accepted");
    let resumedAck: Record<string, unknown> = {};
    await host.waitFor(() => false, 3_000, "the stop to settle").catch(() => undefined);
    for (let attempt = 0; attempt < 60; attempt += 1) {
      resumedAck = await host.command("resumeWorkflowRun", resumed, { workId: runId }, { turnOrigin: "remote-bridge" });
      if (resumedAck.status === "accepted") break;
      await new Promise((done) => setTimeout(done, 500));
    }
    assert.equal(resumedAck.status, "accepted", JSON.stringify(resumedAck));
    await host.waitFor(() => (results.get("R") ?? []).some((result) => /Unattended turn/u.test(result)), 90_000, "the resumed actor's push");
    assert.match((results.get("R") ?? []).find((result) => /Unattended turn/u.test(result))!, /Unattended turn \(remote-bridge\) blocked/u);
  } catch (error) {
    if (process.env.ROW3453_DEBUG) console.log([...results.entries()]);
    throw error;
  } finally {
    host.input.end();
    await agent.catch(() => undefined);
    await model.close();
  }
});
