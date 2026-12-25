import assert from "node:assert/strict";
import test from "node:test";
import { mkdtemp, realpath, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createGuardedFileSave } from "../packages/desktop/src/main/guardedFileSave.js";
import { saveFileGuarded } from "../packages/shared/src/guarded-file-save.js";

const bytes = () => new TextEncoder().encode("editable bytes").buffer;
test("destination selection is followed by current-scope admission and a real disposable write", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-save-1448-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "scene.excalidraw");
  let calls = 0;
  const handle = createGuardedFileSave({ choose: async () => path, isCurrent: () => true });
  const data = bytes();
  const result = await saveFileGuarded(
    (request) => handle("owner", request),
    { data, suggestedName: "scene.excalidraw" },
    () => {
      calls++;
      if (calls === 2) new Uint8Array(data).fill(0);
      return true;
    },
  );
  assert.equal(result.success, true);
  assert.equal(calls, 2);
  assert.equal(await readFile(path, "utf8"), "editable bytes");
});
test("stale scene after destination selection leaves existing destination unchanged", async (t) => {
  const dir = await realpath(await mkdtemp(join(tmpdir(), "orvlet-save-stale-")));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const path = join(dir, "scene.excalidraw");
  await writeFile(path, "existing");
  let current = true;
  const handle = createGuardedFileSave({
    choose: async () => {
      current = false;
      return path;
    },
    isCurrent: () => true,
  });
  const result = await saveFileGuarded(
    (request) => handle("owner", request),
    { data: bytes(), suggestedName: "scene.excalidraw" },
    () => current,
  );
  assert.equal(result.error, "stale_scene");
  assert.equal(await readFile(path, "utf8"), "existing");
});
test("cancel, expired, wrong owner, byte mismatch and duplicate grant cannot write", async () => {
  let writes = 0,
    now = 0;
  const handle = createGuardedFileSave({
    choose: async () => "/unused",
    isCurrent: () => true,
    now: () => now,
    write: async () => {
      writes++;
    },
  });
  const prepare = () =>
    handle("owner", {
      phase: "prepare-guarded",
      suggestedName: "scene.excalidraw",
      bytesLength: bytes().byteLength,
    });
  const first = await prepare();
  assert.ok(first.ticket);
  assert.equal(
    (await handle("other", { phase: "commit-guarded", ticket: first.ticket, data: bytes() }))
      .success,
    false,
  );
  assert.equal(
    (await handle("owner", { phase: "commit-guarded", ticket: first.ticket, data: bytes() }))
      .success,
    true,
  );
  assert.equal(
    (await handle("owner", { phase: "commit-guarded", ticket: first.ticket, data: bytes() }))
      .success,
    false,
  );
  const stale = await prepare();
  now = 60_001;
  assert.equal(
    (await handle("owner", { phase: "commit-guarded", ticket: stale.ticket, data: bytes() }))
      .success,
    false,
  );
  const mismatch = await prepare();
  assert.equal(
    (
      await handle("owner", {
        phase: "commit-guarded",
        ticket: mismatch.ticket,
        data: new ArrayBuffer(2),
      })
    ).success,
    false,
  );
  const cancel = createGuardedFileSave({
    choose: async () => null,
    isCurrent: () => true,
    write: async () => {
      writes++;
    },
  });
  assert.equal(
    (
      await cancel("owner", {
        phase: "prepare-guarded",
        suggestedName: "scene.excalidraw",
        bytesLength: 1,
      })
    ).canceled,
    true,
  );
  assert.equal(writes, 1);
});
test("destroyed owner, invalid request and pending dialog are refused", async () => {
  let current = true;
  let finish!: (value: string | null) => void;
  const handle = createGuardedFileSave({
    choose: () =>
      new Promise((resolve) => {
        finish = resolve;
      }),
    isCurrent: () => current,
  });
  const pending = handle("owner", {
    phase: "prepare-guarded",
    suggestedName: "scene.excalidraw",
    bytesLength: 1,
  });
  assert.equal(
    (
      await handle("owner", {
        phase: "prepare-guarded",
        suggestedName: "scene.excalidraw",
        bytesLength: 1,
      })
    ).error,
    "save_pending",
  );
  current = false;
  finish("/unused");
  assert.equal((await pending).error, "stale_owner");
  assert.equal(
    (
      await handle("owner", {
        phase: "prepare-guarded",
        suggestedName: "../escape",
        bytesLength: 1,
      })
    ).error,
    "invalid_guarded_save",
  );
});
