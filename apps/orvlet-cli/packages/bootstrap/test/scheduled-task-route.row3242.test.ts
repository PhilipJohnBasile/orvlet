// Actual SQLite task reservation owner only; no app, provider, process or native launch.
import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { SqliteSessionStore } from "@orvlet/adapters/storage";
import { persistScheduledAdmission, persistScheduledRejection, SCHEDULED_ADMISSION_ENTRY } from "../src/orvlet-protocol/scheduled-admission.js";
import { SCHEDULED_TASK_RESERVATION_ENTRY, ensureScheduledTaskRecord } from "../src/orvlet-protocol/scheduled-task-owner.js";

for (const mode of ["one-continuing-task", "fresh-provider-session-every-run-in-one-task"]) test(`${mode}: durable reservation survives route A to B but rejects another workspace owner`, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-scheduled-route-"));
  const dbPath = join(dir, "session.sqlite");
  let store = await SqliteSessionStore.openStartup({ dbPath });
  const workspace = { workspacePath: dir, workspaceIdentity: "remote:owner-A", workspaceKey: "remote:owner-A" };
  const reservation = { automationId: "schedule", instanceId: "incarnation", taskId: "session_scheduled_fixture", taskReservationId: "reservation", ...workspace, remoteSessionId: "logical-A", allowCreate: true };
  const input = { workspace, reservation, model: { providerId: "fixture", modelId: "model" }, version: "fixture" };
  try {
    await ensureScheduledTaskRecord({ ...input, store });
    const operation = (route: string, command: string) => ({ operationId: command, promptCommandId: command, revision: "revision", prompt: "unchanged", modelSelection: input.model,
      contextMode: mode as "one-continuing-task" | "fresh-provider-session-every-run-in-one-task", reservation: { ...reservation, remoteSessionId: route } });
    await persistScheduledAdmission(store, operation("logical-A", "A-accepted"));
    await persistScheduledRejection(store, operation("logical-A", "A-rejected"));
    const marker = (await store.sessionEntries({ sessionID: reservation.taskId as never, type: SCHEDULED_TASK_RESERVATION_ENTRY }))[0]!;
    await store.saveSessionEntry({ ...marker, data: { ...(marker.data as object), remoteSessionId: "logical-A" } });
    await store.close(); store = await SqliteSessionStore.openStartup({ dbPath });
    await ensureScheduledTaskRecord({ ...input, store, reservation: { ...reservation, remoteSessionId: "logical-B", allowCreate: false } });
    await persistScheduledAdmission(store, operation("logical-B", "B-accepted"));
    await persistScheduledRejection(store, operation("logical-B", "B-rejected"));
    const receipts = await store.sessionEntries({ sessionID: reservation.taskId as never, type: SCHEDULED_ADMISSION_ENTRY });
    assert.equal(receipts.length, 4);
    for (const receipt of receipts) {
      const saved = receipt.data as { operation: ReturnType<typeof operation> };
      assert.equal(saved.operation.reservation.remoteSessionId, saved.operation.operationId.startsWith("A") ? "logical-A" : "logical-B");
    }
    await assert.rejects(persistScheduledAdmission(store, operation("logical-B", "A-accepted")), /already admitted/);
    assert.equal((await store.listSessions()).length, 1);
    await assert.rejects(ensureScheduledTaskRecord({ ...input, store, workspace: { ...workspace, workspaceIdentity: "remote:owner-B", workspaceKey: "remote:owner-B" }, reservation: { ...reservation, workspaceIdentity: "remote:owner-B", workspaceKey: "remote:owner-B", remoteSessionId: "logical-B", allowCreate: false } }), /project|reservation/);
  } finally { await store.close(); await rm(dir, { recursive: true, force: true }); }
});
