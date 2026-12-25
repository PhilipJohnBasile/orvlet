// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/temporary-chat-fork.test.ts
// specs/temporary-chat.md, "Forks": privacy wins. forkAssistant on a temporary chat is refused with
// guard.forkTemporaryChat and creates no session; a fork that exists anyway is purged with the chat.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import type { SessionId } from "@orvlet/contracts";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { purgeTemporarySession, rememberTemporarySession } from "../src/orvlet-protocol/temporary-sessions.ts";
import { startProtocolAgent } from "./v4-host-harness.ts";

test("forking a temporary chat is refused and creates no session", { timeout: 90_000 }, async () => {
  const harness = await startProtocolAgent(() => ({ text: "Temporary answer." }));
  try {
    const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace, temporary: true });
    assert.equal(created.status, "accepted", JSON.stringify(created));
    const sessionId = (created.result as { sessionId: string }).sessionId;
    await harness.host.subscribe(sessionId);
    await harness.host.command("sendText", sessionId, { text: "A private question." });
    await harness.host.waitForAnswer(sessionId, "Temporary answer.", 30_000);
    const row = harness.host.rows(sessionId).find((entry) => entry.kind === "assistantText" && entry.text === "Temporary answer.")!;
    // The projection may still advance after the answer (title); a stale base is retried with the current one.
    let ack = await harness.host.command("forkAssistant", sessionId, { target: { rowId: row.rowId, entityId: row.entityId } }, harness.host.casBase(sessionId));
    for (let attempt = 0; ack.status === "stale" && attempt < 5; attempt += 1) {
      await new Promise((resolve) => setTimeout(resolve, 200));
      ack = await harness.host.command("forkAssistant", sessionId, { target: { rowId: row.rowId, entityId: row.entityId } }, harness.host.casBase(sessionId));
    }
    assert.equal(ack.status, "failed", JSON.stringify(ack));
    assert.equal(ack.reasonCode, "guard.forkTemporaryChat");
    assert.equal(ack.result, undefined, "no fork session is created");
  } finally {
    await harness.close();
  }
});

test("a fork under a temporary chat is purged with it", async () => {
  const dir = await mkdtemp(join(tmpdir(), "temporary-fork-"));
  try {
    const store = new SqliteSessionStore({ dbPath: join(dir, "sessions.db") });
    const create = (id: string, extra: Record<string, unknown>) =>
      store.createSession({ id: id as SessionId, projectID: "project" as SessionId, slug: id, title: id, directory: dir, version: "test", ...extra } as never);
    await create("ses_temporary", {});
    await create("ses_temporary_fork", { parentID: "ses_temporary" as SessionId, taskType: "fork" });
    await store.saveMessage({ id: "msg_fork", sessionID: "ses_temporary_fork" as SessionId, role: "user", time: { created: Date.now() } } as never);
    const cliStorageRoot = join(dir, "cli");
    await rememberTemporarySession(cliStorageRoot, "ses_temporary");
    await purgeTemporarySession({ cliStorageRoot, sessionStore: store, wipeEngineCaches: async () => ({ requests: 0, completed: 0, failed: 0 }) as never }, "ses_temporary");
    assert.equal(await store.getSession("ses_temporary" as SessionId), null);
    assert.equal(await store.getSession("ses_temporary_fork" as SessionId), null, "the fork goes with the temporary chat");
    store.close();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
