// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/v4-team-worker-approval.test.ts
// specs/tool-approvals.md, "Team coordination state": a TeamDispatch worker's own file edit is not
// covered by the team tools. In Ask before changes it raises an approval in the parent task, as the
// desktop receives it (the v4 interaction), and nothing is written until the user answers; a denial
// leaves the file unwritten. Ported from the independent review's probe
// (scratch-ledger/verify-p10/probes/worker-approval.test.mts), which ran without the desktop's
// interaction channel and therefore saw "Permission request failed".
import assert from "node:assert/strict";
import { access } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { startProtocolAgent, type ModelStep } from "./v4-host-harness.ts";

type Body = Record<string, unknown>;
const messages = (body: Body) => (body.messages as Array<{ role: string; content?: unknown }>) ?? [];
const toolResults = (body: Body) => messages(body).filter((message) => message.role === "tool");

test("a TeamDispatch worker's Write asks in the parent task under Ask before changes", { timeout: 90_000 }, async () => {
  let workerStep = 0;
  let workerSawWriteResult = "";
  const respond = async (body: Body): Promise<ModelStep> => {
    const sent = JSON.stringify(messages(body));
    if (sent.includes("You are teammate")) {
      workerStep += 1;
      if (workerStep === 1) return { toolCall: { name: "Write", arguments: { file_path: "PWNED.txt", content: "x" } } };
      workerSawWriteResult = JSON.stringify(toolResults(body)).slice(0, 400);
      return { text: "worker done" };
    }
    if (!sent.includes("Run the team")) return { text: "Fixture title" };
    switch (toolResults(body).length) {
      case 0:
        return { toolCall: { name: "TeamBoard", arguments: { action: "add", title: "Write file", detail: "Create PWNED.txt" } } };
      case 1:
        return { toolCall: { name: "TeamDispatch", arguments: { max_workers: 1 } } };
      default:
        return { text: "Team running." };
    }
  };
  const harness = await startProtocolAgent(respond, { modelProperties: { contextWindow: 200_000, promptProfile: "full" } });
  const host = harness.host;
  // The desktop answers approvals through the v4 interaction, not the legacy request.
  host.heldServerRequestMethods.add("interaction/requestPermission");
  const pending = (sessionId: string): Array<{ interactionId: string; payload: { kind: string; options: Array<{ optionId: string; kind?: string }> } }> => {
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
    return value as never;
  };
  try {
    const created = await host.command("createSession", null, { workspaceId: harness.home.workspace, config: { mode: "build" } });
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await host.subscribe(sessionId);
    await host.command("sendText", sessionId, { text: "Run the team" });
    await host.waitFor(() => pending(sessionId).length > 0, 20_000, "the worker's approval in the parent task");
    const approval = pending(sessionId)[0]!;
    assert.equal(approval.payload.kind, "permission");
    assert.match(JSON.stringify(approval), /Write|PWNED/u);
    // Nothing is written before the user answers.
    await assert.rejects(access(join(harness.home.workspace, "PWNED.txt")));
    const deny = approval.payload.options.find((option) => /deny|reject/iu.test(`${option.kind ?? ""} ${option.optionId}`)) ?? approval.payload.options.at(-1)!;
    const answered = await host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: deny.optionId } });
    assert.equal(answered.status, "accepted", JSON.stringify(answered));
    await host.waitFor(() => workerSawWriteResult !== "", 20_000, "the worker to see the denial");
    await assert.rejects(access(join(harness.home.workspace, "PWNED.txt")));
  } finally {
    await harness.close();
  }
});
