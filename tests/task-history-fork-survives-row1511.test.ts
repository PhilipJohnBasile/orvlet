// specs/task-history-deletion.md, "Forks": through the real protocol agent, a fork with a running turn
// survives its parent's `task/deleteHistory`: it is not closed, its turn finishes and is saved, and the
// parent's artifact file its copied messages link still exists while the parent's other files are gone.
// Run: pnpm exec tsx --test tests/task-history-fork-survives-row1511.test.ts
import assert from "node:assert/strict";
import { existsSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import test from "node:test";
import { resolveTemporarySessionStorageRoot } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/temporary-sessions.ts";
import { requestText, startProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

test("deleting a parent keeps an open fork running and the parent files the fork links", { timeout: 120_000 }, async () => {
  let release!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  let forkTurnStarted = false;
  const harness = await startProtocolAgent(async (body) => {
    if (requestText(body).includes("FORK_FOLLOW_UP")) {
      forkTurnStarted = true;
      await gate;
      return { text: "Fork turn finished." };
    }
    return { text: "Parent answered." };
  });
  try {
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const parent = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(parent);
    // The prompt links a file the parent stored, as an attachment or tool output would.
    const link = `orvlet-artifact://${parent}/tool-result-kept`;
    await harness.host.command("sendText", parent, { text: `Look at ${link} please.` });
    await harness.host.waitForAnswer(parent, "Parent answered.", 30_000);

    const cliRoot = resolveTemporarySessionStorageRoot(harness.home.env);
    const kept = join(cliRoot, "artifacts", parent, "call_1-tool-result-kept.json");
    const gone = join(cliRoot, "artifacts", parent, "call_2-tool-result-other.json");
    const exec = join(cliRoot, "exec", parent, "output.txt");
    for (const path of [kept, gone, exec]) {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, "{}");
    }

    const row = harness.host.rows(parent).find((entry) => entry.kind === "assistantText" && entry.text === "Parent answered.")!;
    const request = { target: { rowId: row.rowId, entityId: row.entityId } };
    const base = harness.host.casBase(parent);
    let ack = await harness.host.command("forkAssistant", parent, request, base);
    // A deferred post-turn receipt may advance the revision after the answer becomes visible.
    if (ack.status === "stale" && ack.reasonCode === "proto.staleRevision") {
      await harness.host.waitFor(() => harness.host.casBase(parent).baseRevision > base.baseRevision, 5000, "the deferred revision");
      assert.equal(harness.host.casBase(parent).baseLogEpoch, base.baseLogEpoch);
      ack = await harness.host.command("forkAssistant", parent, request, harness.host.casBase(parent));
    }
    assert.equal(ack.status, "accepted", JSON.stringify(ack));
    const fork = (ack.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(fork);
    const sent = await harness.host.command("sendText", fork, { text: "FORK_FOLLOW_UP continue here." });
    assert.equal(sent.status, "accepted", JSON.stringify(sent));
    await harness.host.waitFor(() => forkTurnStarted, 30_000, "the fork's turn reaches the model");

    const response = await harness.host.call("task/deleteHistory", { workspacePath: harness.home.workspace, taskIds: [parent] }, 60_000);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result as { deletedTaskIds: string[]; deletedSessionIds: string[]; refused: unknown[] };
    assert.deepEqual(result.refused, []);
    assert.deepEqual(result.deletedTaskIds, [parent]);
    assert.ok(!result.deletedSessionIds.includes(fork), "the fork is not deleted");

    assert.equal(harness.host.control(fork)?.phase, "running", "the fork was not closed: its turn still runs");
    release();
    await harness.host.waitForAnswer(fork, "Fork turn finished.", 30_000);

    assert.ok(existsSync(kept), "the parent file the fork links stays");
    assert.ok(!existsSync(gone), "the parent's unlinked artifact file is removed");
    assert.ok(!existsSync(exec), "the parent's other files are removed");

    const texts = harness.host.rows(fork).map((entry) => String(entry.text ?? ""));
    assert.ok(texts.some((text) => text.includes("Parent answered.")), "the fork keeps its copy of the conversation");
    assert.ok(texts.some((text) => text.includes("Fork turn finished.")), "the fork's own turn is saved");
  } finally {
    release?.();
    await harness.close();
  }
});
