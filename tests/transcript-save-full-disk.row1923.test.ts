// Run with: pnpm exec tsx --test tests/transcript-save-full-disk.row1923.test.ts
// specs/transcript-save-warning.md (row 1923): a genuinely full disk makes the real session store
// reject a message and a part write, and the real runtime publishes the sticky failed state the
// task view renders. The volume is a RAM disk, so the run needs no user data and leaves nothing behind.
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { closeSync, mkdtempSync, openSync, rmSync, unlinkSync, writeSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { SessionEventType } from "../apps/orvlet-cli/packages/contracts/src/events/session.events.ts";
import { ProductProjection } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol-v4/product-projection.ts";
import { persistMessage, persistPart } from "../apps/orvlet-cli/packages/core/src/runtime/methods/message-persistence.ts";
import { TranscriptWriteQueue } from "../apps/orvlet-cli/packages/core/src/runtime/methods/transcript-write-queue.ts";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";

const SESSION = "ses_row1923";

function sh(...args: string[]): string {
  return execFileSync(args[0]!, args.slice(1), { encoding: "utf8" });
}

/** A real fixed-size volume: an hdiutil RAM disk, HFS+, mounted under a private folder. */
function mountFullDisk(): { mount: string; device: string; detach: () => void } {
  const device = sh("hdiutil", "attach", "-nomount", "ram://262144").trim().split("\n").pop()!.trim();
  sh("newfs_hfs", "-v", "ORVLET_ROW1923", device);
  const mount = mkdtempSync(join(tmpdir(), "orvlet-row1923-disk-"));
  sh("mount", "-t", "hfs", device, mount);
  return {
    mount,
    device,
    detach: () => {
      try {
        sh("hdiutil", "detach", "-force", device);
      } catch {
        /* already detached */
      }
      try {
        rmSync(mount, { recursive: true, force: true });
      } catch {
        /* the mount folder is already gone */
      }
    },
  };
}

/** Writes until the volume reports ENOSPC, leaving the filler in place. */
function fillDisk(mount: string): { filler: string; bytes: number } {
  const filler = join(mount, "filler.bin");
  const fd = openSync(filler, "w");
  let bytes = 0;
  try {
    const block = Buffer.alloc(4096);
    for (;;) {
      try {
        writeSync(fd, block);
        bytes += block.length;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== "ENOSPC") throw error;
        break;
      }
    }
  } finally {
    closeSync(fd);
  }
  return { filler, bytes };
}

function fakeRuntime(store: unknown) {
  const events: any[] = [];
  let sequence = 0;
  const runtime: any = {
    sessionId: SESSION,
    config: {},
    sessionStore: store,
    transcriptWrites: new TranscriptWriteQueue({ retryDelayMs: () => 5 }),
    transcriptSaveState: undefined,
    createEvent: (type: string, payload: unknown) => {
      sequence += 1;
      return {
        id: `evt_row1923_${sequence}`,
        sessionId: SESSION,
        turnId: "turn_row1923",
        type,
        timestamp: 1_790_000_000_000 + sequence,
        traceId: "trace_row1923",
        sequenceNumber: sequence,
        payload,
      };
    },
    appendEvent: async (event: unknown) => void events.push(event),
    logger: { warn() {}, debug() {}, info() {} },
  };
  return { runtime, events };
}

const message: any = {
  id: "msg_row1923",
  sessionID: SESSION,
  role: "user",
  time: { created: 1_790_000_000_000 },
  agent: "orvlet-agent",
  modelSelection: { providerId: "fixture", modelId: "fixture-model" },
  system: [],
  tools: {},
};
const part: any = {
  id: "prt_row1923",
  messageID: "msg_row1923",
  sessionID: SESSION,
  type: "text",
  text: "row 1923",
  time: { created: 1_790_000_000_000 },
};
const trace: any = { traceId: "t", turnId: "u" };

test("a real full volume fails the real store writes and publishes one sticky failed state", async () => {
  const disk = mountFullDisk();
  const store = new SqliteSessionStore({ dbPath: join(disk.mount, "db.sqlite") });
  try {
    await store.createSession({
      id: SESSION,
      projectID: "prj_row1923",
      slug: "row1923",
      directory: disk.mount,
      title: "Row 1923",
      version: "test",
    });
    // The store is open and its schema exists before the volume fills, as in the app.
    const freeBefore = Number(sh("df", "-k", disk.mount).trim().split("\n").pop()!.split(/\s+/)[3]);

    const { runtime, events } = fakeRuntime(store);
    await persistMessage.call(runtime, message, trace);
    await persistPart.call(runtime, part, trace);

    const filler = fillDisk(disk.mount);
    assert.ok(filler.bytes > 100 * 1024 * 1024, `the volume filled (${filler.bytes} bytes written)`);
    const freeAfter = Number(sh("df", "-k", disk.mount).trim().split("\n").pop()!.split(/\s+/)[3]);
    assert.ok(freeAfter < 1024, `the volume is full (${freeAfter} KiB free, was ${freeBefore})`);

    // Row 2602: a failed write is kept in the ordered backlog and the conversation continues.
    await persistMessage.call(runtime, { ...message, id: "msg_row1923_full" }, trace);
    await persistPart.call(runtime, { ...part, id: "prt_row1923_full", messageID: "msg_row1923_full" }, trace);
    assert.equal(runtime.transcriptWrites.pending, 2, "the message and its part wait in order");

    assert.equal(events.length, 1, "one transition, one event across both paths");
    assert.equal(events[0]!.type, SessionEventType.TranscriptSaveChanged);
    assert.equal(events[0]!.payload.state, "failed");
    assert.match(events[0]!.payload.reason, /full|ENOSPC|disk/i);
    console.log(
      `ROW1923 full-disk: volume 128 MiB, filler ${filler.bytes} bytes, free ${freeAfter} KiB (was ${freeBefore}); ` +
        `event ${events[0]!.type} state=${events[0]!.payload.state} reason="${events[0]!.payload.reason}"; backlog 2 queued`,
    );

    // The task view reads the projection, not the runtime.
    const projection = new ProductProjection(SESSION, "epoch_row1923");
    projection.applyEvent(events[0]!);
    assert.deepEqual(projection.getSnapshot().transcriptSave, {
      state: "failed",
      since: events[0]!.payload.since,
      reason: events[0]!.payload.reason,
    });

    // Freeing the disk lets the next writes succeed, and the warning stays because the earlier
    // message and part never reached the disk.
    unlinkSync(filler.filler);
    await runtime.transcriptWrites.flush();
    assert.equal(runtime.transcriptWrites.pending, 0, "the backlog drains once the disk has room");
    await persistMessage.call(runtime, { ...message, id: "msg_row1923_after" }, trace);
    await persistPart.call(runtime, { ...part, id: "prt_row1923_after", messageID: "msg_row1923_after" }, trace);
    assert.equal(events.length, 1, "a later success does not publish another state");
    assert.equal(runtime.transcriptSaveState.state, "failed");
    assert.equal(projection.getSnapshot().transcriptSave?.state, "failed");

    // The backlog landed in order: the failed message and its part are now on disk.
    const reader = new DatabaseSync(join(disk.mount, "db.sqlite"), { readOnly: true });
    try {
      for (const id of ["msg_row1923_full", "msg_row1923_after"]) {
        const rows = reader.prepare("select count(*) as n from message where id = ?").get(id) as
          | { n: number }
          | undefined;
        assert.equal(rows?.n ?? 0, 1, `${id} reached the disk`);
      }
    } finally {
      reader.close();
    }
  } finally {
    store.close();
    disk.detach();
  }
});
