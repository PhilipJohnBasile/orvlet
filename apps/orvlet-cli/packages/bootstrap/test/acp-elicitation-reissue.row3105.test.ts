// Production v4 command admission, runtime, ACP stdio and SQLite shutdown/reopen; no model runs.
import assert from "node:assert/strict";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import test from "node:test";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { ACP_ELICITATION_SESSION_ENTRY_TYPE } from "@orvlet/contracts";
import { runOrvletProtocolAgent } from "../src/orvlet-protocol-entrypoint.ts";
import { createAcpHome } from "./acp-harness.ts";
import { FakeHost } from "./v4-host-harness.ts";

const evidenceRoot = process.env.ORVLET_ROW3105_EVIDENCE_DIR;
const peer = fileURLToPath(new URL("./fixtures/acp-reissue.row3105.mjs", import.meta.url));
async function until<T>(read: () => T | Promise<T>, accept: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  while (true) {
    const value = await read();
    if (accept(value)) return value;
    if (Date.now() > deadline) throw new Error(`Timed out: ${JSON.stringify(value)}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}
function pending(host: FakeHost, sessionId: string): Array<any> {
  let result: Array<any> = [];
  for (const wire of host.frames) {
    if (wire.topic !== `conversation/${sessionId}`) continue;
    const payload = (wire.frame as any)?.payload;
    if (payload?.kind === "snapshot") result = payload.snapshot.pendingInteractions;
    for (const delta of payload?.deltas ?? []) {
      if (delta.op === "state.updated" && delta.patch?.pendingInteractions) result = delta.patch.pendingInteractions;
    }
  }
  return result;
}

for (const behavior of ["reissue", "url", "no-reissue", "no-load", "crash"] as const) {
  test(`cold recovery: ${behavior}, fresh request only, tool approval stays explicit`, { timeout: 90_000 }, async () => {
    const home = await createAcpHome(1);
    if (evidenceRoot) await mkdir(evidenceRoot, { recursive: true });
    const logPath = join(home.home, "peer.jsonl");
    await writeFile(join(home.home, ".orvlet/cli/external-agents.json"), JSON.stringify({ version: 1, agents: [{ id: "reissue-peer", title: "Reissue peer", command: process.execPath, args: [peer, logPath, behavior] }] }));
    const wire = async () => (await readFile(logPath, "utf8").catch(() => "")).trim().split("\n").filter(Boolean).map((line) => JSON.parse(line));
    const start = () => {
      const host = new FakeHost();
      host.heldServerRequestMethods.add("interaction/requestPermission");
      const run = runOrvletProtocolAgent({ cwd: home.workspace, env: home.env, input: host.input, output: host.output, presentationSurface: "orvlet_desktop", version: "test" });
      return { host, run };
    };
    let current = start();
    try {
      const created = await current.host.command("createSession", null, { workspaceId: home.workspace, config: { mode: "build" }, externalAgent: { id: "reissue-peer", worktree: false } });
      assert.equal(created.status, "accepted");
      const sessionId = (created.result as any).sessionId;
      await current.host.subscribe(sessionId);
      await current.host.command("sendText", sessionId, { text: "Ask a question" });
      const first = await until(() => pending(current.host, sessionId), (items) => items.some((item) => item.payload.toolName === "AcpElicitation"));
      const oldId = first.find((item) => item.payload.toolName === "AcpElicitation").interactionId;
      const oldPid = (await wire())[0].pid;
      await current.host.subscribe(sessionId);
      assert.equal(pending(current.host, sessionId).filter((item) => item.interactionId === oldId).length, 1, "live resubscribe retains one current interaction");
      assert.equal((await wire()).filter((item) => item.result?.action === "accept").length, 0);
      if (behavior === "crash") {
        process.kill(oldPid, "SIGKILL");
        await until(() => current.host.control(sessionId), (control) => control?.canStop === false);
      }
      // Closing the host input exercises production shutdown and closes its real SQLite store.
      current.host.input.end();
      await current.run;
      current = start();
      await current.host.subscribe(sessionId);
      const recovered = await until(() => pending(current.host, sessionId), (items) => items.some((item) => item.interactionId === oldId));
      const retained = recovered.find((item) => item.interactionId === oldId).payload;
      assert.equal((retained.mcpElicitation ?? retained.mcpElicitationUrl).recovery, "awaiting-reissue");
      await current.host.command("resolveInteraction", sessionId, { interactionId: oldId, answer: { action: "accept", content: { strategy: "STALE" } } });
      assert.equal((await wire()).filter((item) => !item.method && item.result?.action === "accept").length, 0);
      const resume = await current.host.command("sendText", sessionId, { text: "Resume; reissue the pending question if supported" });
      assert.equal(resume.status, "accepted", JSON.stringify(resume));
      if (behavior === "no-reissue") {
        await current.host.waitForAnswer(sessionId, "Provider did not reissue an answerable question.", 20_000);
        assert.ok(pending(current.host, sessionId).some((item) => item.interactionId === oldId));
        assert.equal((await wire()).filter((item) => item.result?.action === "accept").length, 0);
      } else {
        const fresh = await until(() => pending(current.host, sessionId), (items) => items.some((item) => item.payload.toolName === "AcpElicitation" && item.interactionId !== oldId));
        const question = fresh.find((item) => item.payload.toolName === "AcpElicitation" && item.interactionId !== oldId);
        assert.equal(fresh.some((item) => item.interactionId === oldId), behavior === "no-load", "a fresh native session never supersedes the retained question");
        assert.equal((question.payload.mcpElicitation ?? question.payload.mcpElicitationUrl).recovery, undefined);
        assert.equal((await wire()).filter((item) => item.pid !== oldPid && item.method === "session/prompt").length, behavior === "no-load" ? 1 : 0, "only load-capable providers can reissue before a new prompt");
        // Stale answers remain inert even while a replacement process has a current question.
        await current.host.command("resolveInteraction", sessionId, { interactionId: oldId, answer: { action: "accept", content: { strategy: "STALE" } } });
        const answer = behavior === "url" ? { action: "accept" } : { action: "accept", content: { strategy: "CURRENT" } };
        await current.host.command("resolveInteraction", sessionId, { interactionId: question.interactionId, answer });
        await current.host.command("resolveInteraction", sessionId, { interactionId: question.interactionId, answer });
        const approvals = await until(() => pending(current.host, sessionId), (items) => items.some((item) => item.payload.kind === "permission"));
        const approval = approvals.find((item) => item.payload.kind === "permission");
        assert.ok(approval, "answering a question never auto-approves a tool");
        await current.host.command("resolveInteraction", sessionId, { interactionId: approval.interactionId, answer: { optionId: "deny" } });
        await current.host.waitForAnswer(sessionId, `answer:${behavior === "url" ? "consent" : "CURRENT"};permission:deny`, 20_000);
        const lines = await wire();
        const accepted = lines.filter((item) => !item.method && item.result?.action === "accept");
        assert.equal(accepted.length, 1);
        assert.notEqual(accepted[0].pid, oldPid);
        assert.equal(accepted[0].id, `question-${accepted[0].pid}`);
        assert.doesNotMatch(JSON.stringify(lines), /STALE/u);
      }
      current.host.input.end();
      await current.run;
      const store = await SqliteSessionStore.openStartup({ dbPath: home.env.ORVLET_SESSION_DB_PATH! });
      try {
        const entries = (await store.sessionEntries({ sessionID: sessionId })).filter((entry) => entry.type === ACP_ELICITATION_SESSION_ENTRY_TYPE);
        const unanswered = entries.filter((entry) => (entry.data as any).pending);
        assert.equal(unanswered.length, behavior === "no-reissue" || behavior === "no-load" ? 1 : 0);
        assert.doesNotMatch(JSON.stringify(entries), /CURRENT|STALE/u, "answer values are never persisted");
        assert.ok(entries.every((entry) => typeof (entry.data as any).correlation?.sessionId === "string"));
        if (behavior === "no-load") {
          assert.equal((await wire()).filter((item) => item.method === "session/load").length, 0);
          assert.equal(new Set(entries.map((entry) => (entry.data as any).correlation?.sessionId)).size, 2);
        }
        if (evidenceRoot) await writeFile(join(evidenceRoot, `proof-${behavior}.json`), JSON.stringify({ wire: await wire(), entries, retainedCount: unanswered.length }, null, 2));
      } finally { store.close(); }
    } catch (error) {
      if (evidenceRoot) await writeFile(join(evidenceRoot, `failed-${behavior}-${Date.now()}.json`), JSON.stringify({ wire: await wire(), frames: current.host.frames, notifications: current.host.notifications }, null, 2));
      throw error;
    } finally {
      current.host.input.end();
      await current.run.catch(() => undefined);
      await home.cleanup();
    }
  });
}
