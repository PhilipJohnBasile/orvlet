// Run with: pnpm exec tsx --test apps/orvlet-cli/packages/bootstrap/test/unstarted-run-retry-claim.row3177.test.ts
// specs/interrupted-turns.md, "Accepted runs that never started (row 3177)": the durable claim of
// the one retry, against the real SQLite session store. The marker survives a restart (a second
// store on the same file), a started or superseded run is never claimed, and an agent that is not
// the owner writes nothing.
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { registerTaskStoreConnectionAdmission } from "@orvlet/shared/node";
import type { SessionId, SessionStorePort } from "@orvlet/contracts";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { UNSTARTED_RUN_RETRY_PAYLOAD_KEY } from "@orvlet/core";
import {
  UNSTARTED_RUN_RETRY_ENTRY,
  claimUnstartedRunRetry,
  discardUnstartedRun,
  listUnstartedRunRetries,
  type UnstartedRunRetryOwner,
} from "../src/orvlet-protocol/unstarted-run-retry-owner.ts";
import type { UnstartedRunRetry } from "../src/orvlet-protocol-v4/command-inbox-types.ts";
import { SESSION_ENTRY_TURN_INTERRUPTION } from "../src/orvlet-protocol-v4/turn-interruption.ts";

const SESSION = "sess_claim" as SessionId;
const EPOCH = "epoch-after-restart";

interface Fixture {
  dbPath: string;
  directory: string;
  store: SqliteSessionStore;
  owner(overrides?: Partial<UnstartedRunRetryOwner>): UnstartedRunRetryOwner;
  admit(commandId: string, options?: { text?: string; snapshot?: Record<string, unknown> | null; delivery?: "startNow" | "queue" }): Promise<void>;
  reopen(): Promise<SqliteSessionStore>;
  rows<T>(sql: string, ...params: Array<string | number>): T[];
}

async function withStore(body: (fixture: Fixture) => Promise<void>, workspaceID?: string): Promise<void> {
  const temp = await mkdtemp(join(tmpdir(), "orvlet-retry-claim-"));
  const dbPath = join(temp, "db.sqlite");
  const directory = join(temp, "workspace");
  const stores: SqliteSessionStore[] = [await SqliteSessionStore.openStartup({ dbPath })];
  const current = () => stores[stores.length - 1]!;
  try {
    await current().createSession({
      id: SESSION,
      projectID: "fixture-project",
      ...(workspaceID ? { workspaceID } : {}),
      slug: SESSION,
      directory,
      title: "Retry claim",
      version: "test",
    } as never);
    const fixture: Fixture = {
      dbPath,
      directory,
      get store() {
        return current();
      },
      owner: (overrides = {}) => ({
        store: current() as SessionStorePort,
        assertOwner: () => {},
        workspaceOf: () => ({ workspacePath: directory, ...(workspaceID ? { workspaceIdentity: workspaceID } : {}) }),
        ...overrides,
      }),
      admit: async (commandId, options = {}) => {
        const text = options.text ?? `Text of ${commandId}`;
        await current().saveSessionInput!({
          id: `queue_${commandId}`,
          sessionID: SESSION,
          kind: "sendText",
          delivery: options.delivery ?? "startNow",
          payload: {
            text,
            intent: { queueItemId: `queue_${commandId}`, kind: "sendText", sourceCommandId: commandId },
            sourceCommandType: "sendText",
            ...(options.snapshot === null
              ? {}
              : {
                  [UNSTARTED_RUN_RETRY_PAYLOAD_KEY]: {
                    v: 1,
                    commandId,
                    clientId: "client-1",
                    branchGeneration: 0,
                    workspaceKey: workspaceID ?? directory,
                    payload: { text, toolDisallowlist: ["Bash"] },
                    ...options.snapshot,
                  },
                }),
          },
        });
      },
      reopen: async () => {
        current().close();
        stores.push(await SqliteSessionStore.openStartup({ dbPath }));
        return current();
      },
      rows: <T>(sql: string, ...params: Array<string | number>) => {
        const db = new DatabaseSync(dbPath, { readOnly: true });
        try {
          return db.prepare(sql).all(...params).map((row) => ({ ...row })) as T[];
        } finally {
          db.close();
        }
      },
    };
    await body(fixture);
  } finally {
    current().close();
    await rm(temp, { recursive: true, force: true });
  }
}

/** The claim's verdict and reason; the message is diagnostic text. */
async function claim(owner: UnstartedRunRetryOwner, retry: UnstartedRunRetry) {
  const result = await claimUnstartedRunRetry(owner, retry);
  return result.verdict === "claimed" ? { verdict: "claimed" } : { verdict: "refused", reasonCode: result.reasonCode };
}

/** A raw write to the session row, admitted the way the store admits its own connections. */
function setBranchGeneration(dbPath: string, branchGeneration: number): void {
  const db = new DatabaseSync(dbPath);
  const admission = registerTaskStoreConnectionAdmission(db);
  try {
    db.prepare("update session set revert = ? where id = ?").run(JSON.stringify({ branchGeneration }), SESSION);
  } finally {
    admission.release();
    db.close();
  }
}

const markers = (fixture: Fixture) =>
  fixture.rows<{ id: string }>("select id from session_entry where type = ?", UNSTARTED_RUN_RETRY_ENTRY);
const inputStatus = (fixture: Fixture, commandId: string) =>
  fixture.rows<{ status: string; reason: string | null }>(
    "select status, status_reason as reason from session_input where id = ?",
    `queue_${commandId}`,
  )[0];

async function only(fixture: Fixture, owner = fixture.owner()) {
  const retries = await listUnstartedRunRetries(owner, SESSION, EPOCH);
  assert.equal(retries.length, 1, JSON.stringify(retries));
  return retries[0]!;
}

test("an accepted run that never started is listed with its stored command and claimed once", async () => {
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    assert.equal(retry.commandId, "cmd-a");
    assert.equal(retry.queueItemId, "queue_cmd-a");
    assert.equal(retry.logEpoch, EPOCH);
    assert.deepEqual(retry.command, {
      commandId: "cmd-a",
      clientId: "client-1",
      sessionId: SESSION,
      type: "sendText",
      payload: { text: "Text of cmd-a", toolDisallowlist: ["Bash"] },
      issuedAt: retry.admittedAt,
    });
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "claimed" });
    assert.deepEqual(markers(fixture), [{ id: `admission-retry:${SESSION}:queue_cmd-a` }]);
    assert.equal(inputStatus(fixture, "cmd-a")?.status, "admitted", "the claim does not settle the record");

    const second = await claim(fixture.owner(), retry);
    assert.deepEqual(second, { verdict: "refused", reasonCode: "retry.alreadyRetried" });
    assert.equal(markers(fixture).length, 1);
  });
});

test("the marker survives a restart: the next owner cannot retry again", async () => {
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    assert.equal((await claim(fixture.owner(), retry)).verdict, "claimed");

    // The agent dies again before the turn starts; a new process opens the same database.
    await fixture.reopen();
    const afterRestart = await only(fixture);
    assert.equal(afterRestart.admittedSequence, retry.admittedSequence);
    assert.equal(afterRestart.admittedAt, retry.admittedAt);
    const third = await claim(fixture.owner(), { ...afterRestart, logEpoch: "epoch-third-run" });
    assert.deepEqual(third, { verdict: "refused", reasonCode: "retry.alreadyRetried" });

    await discardUnstartedRun(fixture.owner(), afterRestart);
    assert.deepEqual(inputStatus(fixture, "cmd-a"), { status: "discarded", reason: "session_resumed" });
    assert.deepEqual(await listUnstartedRunRetries(fixture.owner(), SESSION, EPOCH), []);
  });
});

test("a run that started is never claimed", async () => {
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    // The turn started: the atomic promotion wrote the user message and settled the record.
    await fixture.store.promoteSessionInput!({
      id: "queue_cmd-a",
      sessionID: SESSION,
      message: {
        id: "msg_user_a",
        sessionID: SESSION,
        role: "user",
        time: { created: retry.admittedAt + 5 },
        anchor: { sourceCommandId: "cmd-a" },
      } as never,
      parts: [],
    });
    assert.deepEqual(await listUnstartedRunRetries(fixture.owner(), SESSION, EPOCH), [], "a started run is not a candidate");
    const afterStart = await claim(fixture.owner(), retry);
    assert.equal(afterStart.verdict, "refused");
    assert.equal(markers(fixture).length, 0);
  });

  // The transcript names the command but the record was left admitted (a non-atomic promotion).
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    await fixture.store.saveMessage({
      id: "msg_user_a",
      sessionID: SESSION,
      role: "user",
      time: { created: retry.admittedAt - 1 },
      anchor: { sourceCommandId: "cmd-a" },
    } as never);
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "refused", reasonCode: "retry.started" });
    assert.equal(markers(fixture).length, 0);
  });
});

test("a superseded run is never resurrected", async () => {
  // A later message exists in the transcript.
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    await fixture.store.saveMessage({
      id: "msg_later",
      sessionID: SESSION,
      role: "user",
      time: { created: retry.admittedAt + 1_000 },
      anchor: { sourceCommandId: "cmd-later" },
    } as never);
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "refused", reasonCode: "retry.superseded" });
    assert.equal(markers(fixture).length, 0);
  });

  // An input admitted later was promoted.
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    await fixture.admit("cmd-b", { delivery: "queue" });
    await fixture.store.markSessionInputPromoted!({ id: "queue_cmd-b", sessionID: SESSION, promotedMessageID: "msg_b" as never });
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "refused", reasonCode: "retry.superseded" });
  });

  // The last turn is Interrupted: the user decides with Resume or Discard.
  await withStore(async (fixture) => {
    await fixture.store.saveMessage({ id: "msg_old_user", sessionID: SESSION, role: "user", time: { created: 10 } } as never);
    await fixture.store.saveMessage({ id: "msg_old_assistant", sessionID: SESSION, role: "assistant", parentID: "msg_old_user", time: { created: 11 } } as never);
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "refused", reasonCode: "retry.superseded" });
    assert.equal(markers(fixture).length, 0);

    // Once the user discarded the interrupted turn, the task is quiet again and the run is retried.
    const now = Date.now();
    await fixture.store.saveSessionEntry!({
      id: "interruption-resolution",
      sessionID: SESSION,
      type: SESSION_ENTRY_TURN_INTERRUPTION,
      time: { created: now, updated: now },
      data: { kind: "resolution", anchorMessageId: "msg_old_user", resolution: "discarded" },
    });
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "claimed" });
  });
});

test("another run under the same command id is a different identity", async () => {
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    for (const stale of [
      { ...retry, admittedSequence: retry.admittedSequence + 1 },
      { ...retry, admittedAt: retry.admittedAt - 1 },
      { ...retry, queueItemId: "queue_cmd-zzz" },
    ]) {
      assert.deepEqual(await claim(fixture.owner(), stale), { verdict: "refused", reasonCode: "retry.identityMismatch" });
    }
    // A proposal that names a task this agent has no stored task for fails the ownership check first.
    assert.deepEqual(await claim(fixture.owner(), { ...retry, sessionId: "sess_other" }), {
      verdict: "refused",
      reasonCode: "retry.notOwner",
    });
    assert.equal(markers(fixture).length, 0);
  });
});

test("an agent that is not the owner cannot claim and writes nothing", async () => {
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    const refused = { verdict: "refused", reasonCode: "retry.notOwner" };

    // The agent stopped serving, or the task record changed hands.
    const notServing = fixture.owner({ assertOwner: () => { throw new Error("not serving"); } });
    assert.deepEqual(await claim(notServing, retry), refused);
    // Another agent drives the task (the terminal's driver lease).
    const drivenElsewhere = fixture.owner({ assertNotDrivenElsewhere: async () => { throw new Error("driven elsewhere"); } });
    assert.deepEqual(await claim(drivenElsewhere, retry), refused);
    // The agent has no workspace for the task.
    assert.deepEqual(await claim(fixture.owner({ workspaceOf: () => null }), retry), refused);
    // Same path, another workspace identity: a path alone is not an identity.
    const otherIdentity = fixture.owner({ workspaceOf: () => ({ workspacePath: fixture.directory, workspaceIdentity: "remote:other-host" }) });
    assert.deepEqual(await claim(otherIdentity, retry), refused);
    // Ownership lost between the checks and the append: the store runs the check right before SQL.
    let calls = 0;
    const lostLate = fixture.owner({ assertOwner: () => { calls += 1; if (calls > 1) throw new Error("lost"); } });
    assert.deepEqual(await claim(lostLate, retry), refused);

    assert.equal(markers(fixture).length, 0, "no refusal wrote a marker");
    assert.equal(inputStatus(fixture, "cmd-a")?.status, "admitted");
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "claimed" }, "the owner still can");
  });
});

test("a run accepted on an earlier branch or for another workspace is never resurrected", async () => {
  // The conversation was rewound after the admission: the task's branch generation moved on.
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    setBranchGeneration(fixture.dbPath, 1);
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "refused", reasonCode: "retry.superseded" });
    assert.equal(markers(fixture).length, 0);
  });

  // The task moved to another workspace since the admission: the snapshot names the earlier one.
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a", { snapshot: { workspaceKey: "remote:first-host" } });
    const retry = await only(fixture);
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "refused", reasonCode: "retry.superseded" });
    assert.equal(markers(fixture).length, 0);
  }, "remote:second-host");
});

test("candidates are listed in admission order; other admitted inputs are not listed", async () => {
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    await fixture.admit("cmd-queue", { delivery: "queue" });
    await fixture.admit("cmd-old-build", { snapshot: null });
    await fixture.admit("cmd-b");
    const retries = await listUnstartedRunRetries(fixture.owner(), SESSION, EPOCH);
    assert.deepEqual(retries.map((retry) => retry.commandId), ["cmd-a", "cmd-b"]);
    assert.ok(retries[0]!.admittedSequence < retries[1]!.admittedSequence);
  });
});

test("a remote workspace is owned by its identity, not by its path", async () => {
  await withStore(async (fixture) => {
    await fixture.admit("cmd-a");
    const retry = await only(fixture);
    // The same path without the identity is another workspace.
    const pathOnly = fixture.owner({ workspaceOf: () => ({ workspacePath: fixture.directory }) });
    assert.deepEqual(await claim(pathOnly, retry), { verdict: "refused", reasonCode: "retry.notOwner" });
    assert.deepEqual(await claim(fixture.owner(), retry), { verdict: "claimed" });
  }, "remote:fixture-host");
});
