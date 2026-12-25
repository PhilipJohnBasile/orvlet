// Row 1511 v292 (specs/task-history-deletion.md): deleting a task removes its history. Through the
// real protocol agent: a task is created and answered, its per-session files exist (including model
// input/output records in debug/ and rollout/), then the Host's `task/deleteHistory` closes it,
// deletes its session tree and files, and no byte of its unique marker remains anywhere in the
// isolated home, in UTF-8 or UTF-16. The store's deletion admission still refuses a task another
// connection holds open.
// Run: pnpm exec tsx --test tests/task-history-deletion-row1511.test.ts
import assert from "node:assert/strict";
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { SqliteSessionStore } from "../apps/orvlet-cli/packages/adapters/src/storage/session-store/sqlite-session-store.ts";
import { resolveTemporarySessionStorageRoot } from "../apps/orvlet-cli/packages/bootstrap/src/orvlet-protocol/temporary-sessions.ts";
import { startProtocolAgent } from "../apps/orvlet-cli/packages/bootstrap/test/v4-host-harness.ts";

/** Every file under `root` holding `marker` as UTF-8 or UTF-16LE bytes. */
async function filesContaining(root: string, marker: string): Promise<string[]> {
  const needles = [Buffer.from(marker, "utf8"), Buffer.from(marker, "utf16le")];
  const hits: string[] = [];
  const walk = async (dir: string): Promise<void> => {
    for (const entry of await readdir(dir, { withFileTypes: true }).catch(() => [])) {
      const path = join(dir, entry.name);
      if (entry.isDirectory()) await walk(path);
      else if (entry.isFile() && (await stat(path)).size < 512 * 1024 * 1024) {
        const bytes = await readFile(path).catch(() => Buffer.alloc(0));
        if (needles.some((needle) => bytes.includes(needle))) hits.push(path.slice(root.length + 1));
      }
    }
  };
  await walk(root);
  return hits;
}

test("row 1511: task/deleteHistory removes the task's rows, files and model input/output records; nothing of it remains in the home", { timeout: 120_000 }, async () => {
  const marker = `ROW1511_DELETE_${randomUUID().replaceAll("-", "")}`;
  const keep = `ROW1511_KEEP_${randomUUID().replaceAll("-", "")}`;
  const harness = await startProtocolAgent((body) => {
    const text = JSON.stringify(body);
    return { text: text.includes(keep) ? "Kept task answered." : "Noted." };
  });
  try {
    const create = async (text: string) => {
      const created = await harness.host.command("createSession", null, { workspaceId: harness.home.workspace });
      assert.equal(created.status, "accepted", JSON.stringify(created));
      const sessionId = (created.result as { sessionId: string }).sessionId;
      await harness.host.subscribe(sessionId);
      await harness.host.command("sendText", sessionId, { text });
      return sessionId;
    };
    const doomed = await create(`${marker} please note my locker code.`);
    await harness.host.waitForAnswer(doomed, "Noted.", 30_000);
    const kept = await create(`${keep} a task that stays.`);
    await harness.host.waitForAnswer(kept, "Kept task answered.", 30_000);

    // Per-session files the runtime writes beside the database; tests do not write model I/O, so
    // the records a development (debug/) or packaged (rollout/) build keeps are placed here.
    const cliRoot = resolveTemporarySessionStorageRoot(harness.home.env);
    const sessionFiles = [
      join(cliRoot, "debug", `model-io-${doomed}.jsonl`),
      join(cliRoot, "rollout", `model-io-${doomed}.jsonl`),
      join(cliRoot, "exec", doomed, "output.txt"),
      join(cliRoot, "sessions", doomed, "subagent.json"),
    ];
    for (const path of sessionFiles) {
      await mkdir(join(path, ".."), { recursive: true });
      await writeFile(path, `{"messages":[{"role":"user","content":"${marker}"}]}\n`);
    }
    await writeFile(join(cliRoot, "rollout", `model-io-${kept}.jsonl`), `{"content":"${keep}"}\n`);
    const before = await filesContaining(harness.home.home, marker);
    assert.ok(before.some((path) => path.endsWith("sessions.db") || path.includes("sessions.db")), `the store held the task: ${before.join(", ")}`);

    const response = await harness.host.call("task/deleteHistory", { workspacePath: harness.home.workspace, taskIds: [doomed] }, 60_000);
    assert.equal(response.error, undefined, JSON.stringify(response.error));
    const result = response.result as { deletedTaskIds: string[]; deletedSessionIds: string[]; refused: unknown[]; walCleared: boolean };
    assert.deepEqual(result.deletedTaskIds, [doomed]);
    assert.ok(result.deletedSessionIds.includes(doomed));
    assert.deepEqual(result.refused, []);
    assert.equal(result.walCleared, true);
    for (const path of sessionFiles) assert.equal(existsSync(path), false, `${path} removed`);

    const after = await filesContaining(harness.home.home, marker);
    assert.deepEqual(after, [], `no byte of the deleted task remains (UTF-8 or UTF-16): ${after.join(", ")}`);
    // The other task and its files are untouched.
    assert.ok((await filesContaining(harness.home.home, keep)).length >= 2, "the kept task's rows and records remain");
    // Deleting it again is a no-op that still reports it gone.
    const again = await harness.host.call("task/deleteHistory", { workspacePath: harness.home.workspace, taskIds: [doomed] });
    assert.deepEqual((again.result as { deletedTaskIds: string[] }).deletedTaskIds, [doomed]);
    console.log(JSON.stringify({ before, after, result }, null, 2));
  } finally {
    await harness.close();
  }
});

test("row 1511: the owning agent's deletion still refuses a task another connection holds open", { timeout: 60_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "row1511-admission-"));
  const dbPath = join(dir, "sessions.db");
  const id = (value: string) => value as never;
  const seed = new SqliteSessionStore({ dbPath });
  await seed.createSession({ id: id("task-held"), projectID: id("project-fixture"), slug: "held", title: "held", directory: dir, version: "test" });
  seed.close();
  const owner = new SqliteSessionStore({ dbPath });
  const deleter = new SqliteSessionStore({ dbPath });
  try {
    // The owner reads it, and so claims it; the deleting connection's own claim does not count.
    await owner.getSession(id("task-held"));
    await deleter.getSession(id("task-held"));
    await assert.rejects(deleter.deleteOwnedSessionTree(id("task-held"), {}), /owning client/u);
    owner.close();
    const deleted = await deleter.deleteOwnedSessionTree(id("task-held"), {});
    assert.deepEqual(deleted.sessionIds, ["task-held"]);
    assert.equal(deleted.walCleared, true);
    assert.equal(await deleter.getSession(id("task-held")), null);
  } finally {
    deleter.close();
    await rm(dir, { recursive: true, force: true });
  }
});
