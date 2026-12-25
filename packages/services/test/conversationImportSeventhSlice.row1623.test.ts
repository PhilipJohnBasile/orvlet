// Run with: pnpm exec tsx --test packages/services/test/conversationImportSeventhSlice.row1623.test.ts
// Row 1623 seventh slice (specs/conversation-import-wizard.md, "Seventh slice"), synthetic corpora
// authored here only (no real ~/.codex, ~/.zcode or ~/.claude data is read):
// - Codex `.jsonl.zst` rollouts are decompressed in memory with Node's zstd decoder and import
//   like plain rollouts; a corrupt or oversized stream refuses the file whole.
// - The current ZCode CLI store (`~/.zcode/cli/db/db.sqlite`, schema from zai-org/ZCode
//   migrations) is read through a private copy that includes the live WAL: top-level sessions
//   become preview rows, children and deleted sessions are counted, a malformed session refuses
//   whole, an unknown schema refuses the store, and the database + WAL stay byte-identical.
// - The conversation import ledger makes one source session one task across the wizard, a Host
//   restart and the onboarding Sessions step.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdtemp, mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import test from "node:test";
import { zstdCompressSync } from "node:zlib";
import { convertZcodeDatabaseSessionStrict } from "@orvlet/shared/conversation-import-sources";
import {
  CODEX_SESSION_MATCHER,
  ZCODE_SESSION_MATCHER,
  discoverSessionFiles,
} from "../src/orvlet-agent/claudeCodeSessionDiscovery.ts";
import { createClaudeCodeSessionImportWizard } from "../src/orvlet-agent/claudeCodeSessionImportWizard.ts";
import {
  conversationImportLedgerPath,
  createConversationImportLedger,
} from "../src/orvlet-agent/conversationImportLedger.ts";
import { readZcodeSessionDatabase } from "../src/orvlet-agent/zcodeSessionDatabase.ts";

const NOW = new Date("2026-10-20T00:00:00Z");
// Built at runtime so this file never contains a token-shaped literal.
const SECRET = ["s", "k", "-"].join("") + "z".repeat(30);
const line = (value: unknown) => JSON.stringify(value);
const sha = async (path: string) => createHash("sha256").update(await readFile(path)).digest("hex");

function codexRollout(id: string, userText: string): string {
  return `${[
    line({ timestamp: "2026-10-01T09:00:00Z", type: "session_meta", payload: { id, cwd: "/work/app" } }),
    line({ timestamp: "2026-10-01T09:00:02Z", type: "response_item", payload: { type: "message", role: "user", content: [{ type: "input_text", text: `${userText} key ${SECRET}` }] } }),
    line({ timestamp: "2026-10-01T09:00:08Z", type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "Done." }] } }),
    "",
  ].join("\n")}`;
}

function newWizard(options: Partial<Parameters<typeof createClaudeCodeSessionImportWizard>[0]>) {
  const imported: { kind: string; title: string }[] = [];
  const lease = {};
  const wizard = createClaudeCodeSessionImportWizard({
    importBundle: async (params, onCreated) => {
      const taskId = `task-${imported.length + 1}-${Math.random().toString(16).slice(2, 6)}`;
      imported.push({ kind: params.bundle.source.kind, title: params.bundle.title });
      onCreated(taskId);
      return { taskId } as never;
    },
    admission: async () => lease,
    roots: [],
    now: () => NOW.getTime(),
    ...options,
  });
  return { wizard, imported };
}

const target = { workspacePath: "/work/target" };

test("Codex .jsonl.zst rollouts are listed, decompressed in memory and imported; corrupt streams refuse whole", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1623-zst-"));
  const day = join(home, ".codex", "sessions", "2026", "10", "02");
  await mkdir(day, { recursive: true });
  const good = join(day, "rollout-2026-10-02T09-00-00-thread-zst.jsonl.zst");
  const corrupt = join(day, "rollout-2026-10-02T10-00-00-thread-bad.jsonl.zst");
  await writeFile(good, zstdCompressSync(Buffer.from(codexRollout("thread-zst", "Compressed work"))));
  await writeFile(corrupt, Buffer.from("not a zstd frame"));
  const before = { good: await sha(good), corrupt: await sha(corrupt) };

  const found = await discoverSessionFiles([join(home, ".codex", "sessions")], CODEX_SESSION_MATCHER);
  assert.equal(found.sessions.length, 2);
  assert.equal(found.unsupportedFiles, 0);

  const { wizard, imported } = newWizard({ sourceRoots: { codex: [join(home, ".codex", "sessions")] } });
  try {
    const preview = await wizard.stage({ ...target, source: "codex", paths: [good, corrupt] });
    assert.equal(preview.bundlesReady, 1);
    const ready = preview.files.find((file) => file.bundleCount === 1);
    assert.match(ready?.dedupeKey ?? "", /^codex:thread-zst:/u);
    assert.ok((ready?.redactions ?? 0) > 0, "the secret inside the compressed rollout was redacted");
    assert.match(preview.files.find((file) => file.path === corrupt)?.refusal ?? "", /could not be decoded; it was refused whole/u);
    const applied = await wizard.apply({ ...target, token: preview.token, dedupeKeys: [ready!.dedupeKey!] });
    assert.equal(applied.results.filter((result) => result.taskId).length, 1);
    assert.deepEqual(imported.map((entry) => entry.kind), ["codex"]);
    assert.ok(!JSON.stringify(imported).includes(SECRET));
  } finally {
    wizard.dispose();
  }
  assert.deepEqual({ good: await sha(good), corrupt: await sha(corrupt) }, before, "compressed sources unchanged");
  // No decompressed copy was ever written next to the source.
  assert.equal((await stat(join(day, "rollout-2026-10-02T09-00-00-thread-zst.jsonl")).catch(() => null)), null);
});

/** The upstream session/message/part tables (0001 + 0009/0012/0014/0023 columns). */
function createZcodeSchema(db: DatabaseSync) {
  db.exec(`
    pragma journal_mode = wal;
    pragma wal_autocheckpoint = 0;
    create table session (
      id text primary key, project_id text not null, workspace_id text, parent_id text,
      slug text not null, directory text not null, path text, title text not null,
      version text not null, share_url text, summary_additions integer, summary_deletions integer,
      summary_files integer, summary_diffs text, revert text, permission text,
      time_created integer not null, time_updated integer not null, time_compacting integer,
      time_archived integer, task_type text, title_source text, title_message_id text,
      time_title_updated integer, trace_id text, time_deleted integer, last_outcome text
    );
    create table message (
      id text primary key, session_id text not null references session(id) on delete cascade,
      time_created integer not null, time_updated integer not null, data text not null, sequence integer
    );
    create table part (
      id text primary key, message_id text not null references message(id) on delete cascade,
      session_id text not null, time_created integer not null, time_updated integer not null,
      data text not null, sequence integer
    );
  `);
}

function addSession(
  db: DatabaseSync,
  session: { id: string; title: string; parentId?: string; deleted?: boolean; updated: number },
  messages: { id: string; info: unknown; parts: unknown[] }[],
) {
  db.prepare(
    `insert into session (id, project_id, parent_id, slug, directory, title, version, time_created, time_updated, time_deleted)
     values (?, 'proj', ?, 'slug', '/work/zcode-app', ?, '0.16.9', 1, ?, ?)`,
  ).run(session.id, session.parentId ?? null, session.title, session.updated, session.deleted ? 5 : null);
  messages.forEach((message, index) => {
    db.prepare(
      "insert into message (id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?)",
    ).run(message.id, session.id, 10 + index, 10 + index, typeof message.info === "string" ? message.info : JSON.stringify(message.info), index);
    message.parts.forEach((part, partIndex) => {
      db.prepare(
        "insert into part (id, message_id, session_id, time_created, time_updated, data, sequence) values (?, ?, ?, ?, ?, ?, ?)",
      ).run(`${message.id}-p${partIndex}`, message.id, session.id, 10 + index, 10 + index, typeof part === "string" ? part : JSON.stringify(part), partIndex);
    });
  });
}

const userInfo = () => ({ role: "user", time: { created: 1_000 }, agent: "build", modelSelection: { providerId: "glm", modelId: "glm-x" } });
const assistantInfo = { role: "assistant", time: { created: 2_000 }, parentID: "m1", modelId: "glm-x", providerId: "glm", mode: "build", agent: "build", path: { cwd: "/w", root: "/w" }, cost: 0, tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } } };

async function plantZcodeDatabase() {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1623-zdb-"));
  const dir = join(home, ".zcode", "cli", "db");
  await mkdir(dir, { recursive: true });
  const path = join(dir, "db.sqlite");
  const db = new DatabaseSync(path);
  createZcodeSchema(db);
  addSession(db, { id: "ses_good", title: "Fix the ZCode loader", updated: 300 }, [
    { id: "m1", info: userInfo(), parts: [{ type: "text", text: `Fix the loader; key ${SECRET}` }, { type: "text", text: "<injected>", synthetic: true }] },
    {
      id: "m2",
      info: assistantInfo,
      parts: [
        { type: "step-start" },
        { type: "reasoning", text: "hidden" },
        { type: "text", text: "Reading the loader." },
        { type: "tool", callID: "c1", tool: "read", state: { status: "completed", input: { filePath: "loader.ts" }, output: "body", title: "loader.ts", metadata: {}, time: { start: 1, end: 2 } } },
        { type: "text", text: "Fixed it." },
      ],
    },
  ]);
  addSession(db, { id: "ses_child", title: "Subagent", parentId: "ses_good", updated: 310 }, [
    { id: "c1m", info: userInfo(), parts: [{ type: "text", text: "child" }] },
  ]);
  addSession(db, { id: "ses_deleted", title: "Deleted", deleted: true, updated: 320 }, [
    { id: "d1m", info: userInfo(), parts: [{ type: "text", text: "deleted" }] },
  ]);
  addSession(db, { id: "ses_broken", title: "Broken", updated: 200 }, [
    { id: "b1m", info: userInfo(), parts: ["{not json"] },
  ]);
  // The connection stays open: these rows live only in the WAL, as with a running ZCode.
  return { home, path, db };
}

test("the current ZCode database converts per session through a private copy; the store stays byte-identical", async () => {
  const { home, path, db } = await plantZcodeDatabase();
  try {
    assert.ok((await stat(`${path}-wal`)).size > 0, "the synthetic rows are in the live WAL");
    const before = { db: await sha(path), wal: await sha(`${path}-wal`) };

    const read = await readZcodeSessionDatabase(path, { maxSessions: 10 });
    assert.deepEqual(read.sessions.map((session) => session.session.id), ["ses_good", "ses_broken"], "top-level, newest first");
    assert.equal(read.skippedChildSessions, 1);
    assert.equal(read.skippedDeletedSessions, 1);
    assert.equal(read.moreSessions, 0);
    assert.ok(read.sourceByteIdentical);

    const converted = convertZcodeDatabaseSessionStrict(read.sessions[0]!, NOW);
    assert.match(converted.dedupeKey, /^zcode-db:ses_good:[0-9a-f]{16}$/u);
    assert.deepEqual(converted.bundle.entries.map((entry) => entry.kind), ["user", "assistant", "tool", "assistant"]);
    assert.equal(converted.bundle.title, "Fix the ZCode loader");
    assert.ok(converted.bundle.redaction.count > 0 && !JSON.stringify(converted.bundle).includes(SECRET));
    assert.ok(!JSON.stringify(converted.bundle).includes("<injected>"), "synthetic text is left out");
    for (const label of ["Reasoning omitted", "Tool results omitted", "Synthetic and injected messages omitted", "Model, provider and mode settings not carried"])
      assert.ok(converted.warnings.some((warning) => warning.startsWith(label)), label);
    assert.throws(() => convertZcodeDatabaseSessionStrict(read.sessions[1]!, NOW), /not valid JSON; the whole session was refused/u);

    const limited = await readZcodeSessionDatabase(path, { maxSessions: 1 });
    assert.equal(limited.sessions.length, 1);
    assert.equal(limited.moreSessions, 1);

    const zcodeRoots = [join(home, ".zcode", "v2", "sessions"), path];
    const found = await discoverSessionFiles(zcodeRoots, ZCODE_SESSION_MATCHER);
    assert.deepEqual(found.sessions.map((session) => session.path), [path], "the database is discovered by stat only");

    const { wizard, imported } = newWizard({ sourceRoots: { zcode: zcodeRoots } });
    try {
      const preview = await wizard.stage({ ...target, source: "zcode", paths: [path] });
      assert.equal(preview.files.length, 2);
      assert.equal(preview.bundlesReady, 1);
      assert.equal(preview.files[0]?.fileName, "db.sqlite#ses_good");
      assert.ok(preview.files[0]?.warnings.includes("Subagent and fork sessions not imported: 1."));
      assert.ok(preview.files[0]?.warnings.includes("Deleted sessions not imported: 1."));
      assert.match(preview.files[1]?.refusal ?? "", /whole session was refused/u);
      const applied = await wizard.apply({ ...target, token: preview.token, dedupeKeys: [preview.files[0]!.dedupeKey!] });
      assert.equal(applied.results[0]?.taskId !== undefined, true);
      wizard.release({ ...target, token: preview.token });
      const again = await wizard.stage({ ...target, source: "zcode", paths: [path] });
      assert.equal(again.bundlesReady, 0, "a second run imports zero duplicates");
      assert.deepEqual(imported.map((entry) => entry.kind), ["zcode"]);
      // A database path that is not a Host-chosen ZCode root is never opened as SQLite.
      const elsewhere = await wizard.stage({ ...target, source: "zcode", paths: [join(home, "db.sqlite")] });
      assert.equal(elsewhere.files[0]?.bundleCount, 0);
    } finally {
      wizard.dispose();
    }
    assert.deepEqual({ db: await sha(path), wal: await sha(`${path}-wal`) }, before, "database and WAL byte-identical");
  } finally {
    db.close();
  }
});

test("a ZCode database with an unknown schema or that is not SQLite is refused whole", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1623-zdb-bad-"));
  const odd = join(home, "odd.sqlite");
  const db = new DatabaseSync(odd);
  db.exec("create table session (id text primary key, name text); create table message (id text); create table part (id text);");
  db.close();
  await assert.rejects(readZcodeSessionDatabase(odd, { maxSessions: 5 }), /schema this version of Orvlet does not recognize/u);
  const notDb = join(home, "db.sqlite");
  await writeFile(notDb, "plain text, not sqlite");
  await assert.rejects(readZcodeSessionDatabase(notDb, { maxSessions: 5 }), /not a readable SQLite database|does not recognize/u);
  const { wizard } = newWizard({ sourceRoots: { zcode: [notDb] } });
  try {
    const preview = await wizard.stage({ ...target, source: "zcode", paths: [notDb] });
    assert.equal(preview.bundlesReady, 0);
    assert.ok(preview.files[0]?.refusal, "the store is refused, nothing guessed");
  } finally {
    wizard.dispose();
  }
});

function claudeSession(sessionId: string, text: string) {
  return [
    line({ type: "user", sessionId, cwd: "/work/claude-proj", timestamp: "2026-10-01T10:00:00Z", message: { role: "user", content: text } }),
    line({ type: "assistant", sessionId, timestamp: "2026-10-01T10:00:05Z", message: { role: "assistant", content: [{ type: "text", text: "Answered." }] } }),
    "",
  ].join("\n");
}

test("the import ledger keeps one Claude session one task across restarts, growth and the Sessions step", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1623-ledger-"));
  const projects = join(home, ".claude", "projects", "-work-claude-proj");
  await mkdir(projects, { recursive: true });
  const file = join(projects, "sess-one.jsonl");
  await writeFile(file, claudeSession("sess-one", "First question"));
  const ledgerPath = conversationImportLedgerPath(join(home, ".orvlet", "v2"));
  const ledger = createConversationImportLedger({ filePath: () => ledgerPath });
  const tasks = new Set<string>();
  const shared = { ledger, taskExists: async (entry: { taskId: string }) => tasks.has(entry.taskId) };

  const first = newWizard(shared);
  let createdTask = "";
  try {
    const preview = await first.wizard.stage({ ...target, paths: [file] });
    assert.equal(preview.bundlesReady, 1);
    const applied = await first.wizard.apply({ ...target, token: preview.token, dedupeKeys: [preview.files[0]!.dedupeKey!] });
    createdTask = applied.results[0]!.taskId!;
    tasks.add(createdTask);
  } finally {
    first.wizard.dispose();
  }
  const stored = JSON.parse(await readFile(ledgerPath, "utf8")) as { entries: { identity: string; taskId: string; via: string }[] };
  assert.deepEqual(stored.entries.map((entry) => [entry.identity, entry.taskId, entry.via]), [["claude-code:sess-one", createdTask, "wizard"]]);
  assert.ok(!JSON.stringify(stored).includes("First question"), "the ledger holds no message text");
  assert.equal((await stat(ledgerPath)).mode & 0o777, 0o600);

  // A Host restart (a fresh owner) and a session that grew since: still one task.
  await writeFile(file, `${claudeSession("sess-one", "First question")}${line({ type: "user", sessionId: "sess-one", timestamp: "2026-10-02T10:00:00Z", message: { role: "user", content: "A follow-up" } })}\n`);
  const restarted = newWizard(shared);
  try {
    const preview = await restarted.wizard.stage({ ...target, paths: [file] });
    assert.equal(preview.bundlesReady, 0);
    assert.equal(preview.files[0]?.skippedReason, "Already imported as a task by an earlier import.");
    assert.equal(restarted.imported.length, 0);
  } finally {
    restarted.wizard.dispose();
  }

  // Deleting the task lets the session be imported again (it would not be a second task).
  tasks.delete(createdTask);
  const afterDelete = newWizard(shared);
  try {
    const preview = await afterDelete.wizard.stage({ ...target, paths: [file] });
    assert.equal(preview.bundlesReady, 1);
    afterDelete.wizard.release({ ...target, token: preview.token });
  } finally {
    afterDelete.wizard.dispose();
  }

  // A session the onboarding Sessions step imported (recorded, or found by its deterministic
  // task id from before the ledger) is skipped by the wizard with that reason.
  const other = join(projects, "sess-two.jsonl");
  await writeFile(other, claudeSession("sess-two", "Second question"));
  await ledger.record({ identity: "claude-code:sess-two", taskId: "claude-import-two", workspacePath: "/work/claude-proj", via: "sessions-step", importedAt: 1 });
  tasks.add("claude-import-two");
  const third = join(projects, "sess-three.jsonl");
  await writeFile(third, claudeSession("sess-three", "Third question"));
  const lookups: [string, string][] = [];
  const viaSessions = newWizard({
    ...shared,
    sessionsStepTask: async (cwd, sessionId) => {
      lookups.push([cwd, sessionId]);
      return sessionId === "sess-three" ? "claude-import-three" : undefined;
    },
  });
  try {
    const preview = await viaSessions.wizard.stage({ ...target, paths: [other, third] });
    assert.equal(preview.bundlesReady, 0);
    for (const row of preview.files)
      assert.equal(row.skippedReason, "Already imported as a task through the onboarding Sessions step.");
    assert.deepEqual(lookups, [["/work/claude-proj", "sess-three"]], "the legacy lookup uses the unredacted session cwd");
  } finally {
    viaSessions.wizard.dispose();
  }

  // Imported elsewhere between preview and apply: no second task is created.
  const fourth = join(projects, "sess-four.jsonl");
  await writeFile(fourth, claudeSession("sess-four", "Fourth question"));
  const racing = newWizard(shared);
  try {
    const preview = await racing.wizard.stage({ ...target, paths: [fourth] });
    assert.equal(preview.bundlesReady, 1);
    await ledger.record({ identity: "claude-code:sess-four", taskId: "claude-import-four", workspacePath: "/work/claude-proj", via: "sessions-step", importedAt: 2 });
    tasks.add("claude-import-four");
    const applied = await racing.wizard.apply({ ...target, token: preview.token, dedupeKeys: [preview.files[0]!.dedupeKey!] });
    assert.match(applied.results[0]?.error ?? "", /no second task was created/u);
    assert.equal(racing.imported.length, 0);
  } finally {
    racing.wizard.dispose();
  }
});

test("the same session in two files of one preview is staged once", async () => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-row1623-twice-"));
  const a = join(home, "rollout-2026-10-01T09-00-00-thread-x.jsonl");
  const b = join(home, "rollout-2026-10-03T09-00-00-thread-x.jsonl");
  await writeFile(a, codexRollout("thread-x", "Original"));
  await writeFile(b, codexRollout("thread-x", "Original, then more"));
  const { wizard } = newWizard({});
  try {
    const preview = await wizard.stage({ ...target, source: "codex", paths: [a, b] });
    assert.equal(preview.bundlesReady, 1);
    assert.equal(preview.files[1]?.skippedReason, "The same session is in another file of this preview; only the first is staged.");
  } finally {
    wizard.dispose();
  }
});
