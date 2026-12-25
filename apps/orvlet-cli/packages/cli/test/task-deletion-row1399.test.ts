import assert from "node:assert/strict";
import test from "node:test";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { DatabaseSync } from "node:sqlite";
import { mkdtemp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { SqliteSessionStore } from "../../adapters/src/storage/session-store/sqlite-session-store.ts";
import { runSqliteSessionMigrations } from "../../adapters/src/storage/session-store/migration-runner.ts";
import { deleteOrvletSession, readOrvletSession, setOrvletSessionArchived, readOrvletUsageStats, importOrvletTaskBundle } from "../../bootstrap/src/cli-task-store.ts";
import { listOrvletSessions } from "../../bootstrap/src/sessions.ts";
import { createTaskCommandDeps } from "../src/task-command-deps.ts";
import { createCommandCenter } from "../src/command-center/create.ts";
import { parseTaskArgs } from "../src/command-center/handlers/tasks.ts";

const storeModule = fileURLToPath(new URL('../../adapters/src/storage/session-store/sqlite-session-store.ts', import.meta.url));
const writerModule = fileURLToPath(new URL('./fixtures/task-writer-row1399.ts', import.meta.url));
const id = (value: string) => value as never;
const session = (value: string, directory: string, parent?: string, workspace?: string) => ({
  id: id(value), projectID: id('project-fixture'), slug: value, title: value, directory,
  version: 'test', ...(parent ? { parentID: id(parent) } : {}), ...(workspace ? { workspaceID: workspace as never } : {}),
});

async function fixture(t: test.TestContext) {
  const root = await mkdtemp(join(tmpdir(), 'orvlet-row1399-'));
  const dbPath = join(root, 'tasks.db');
  t.after(() => rm(root, { recursive: true, force: true }));
  const open = () => new SqliteSessionStore({ dbPath });
  const seed = open();
  for (const value of ['task-delete', 'task-neighbor', 'task-current']) await seed.createSession(session(value, root));
  await seed.createSession(session('task-child', root, 'task-delete'));
  await seed.saveMessage({ id: id('message-fixture'), sessionID: id('task-delete'), role: 'user', agent: 'test', time: { created: 1 } });
  await seed.savePart({ id: id('part-fixture'), sessionID: id('task-delete'), messageID: id('message-fixture'), type: 'text', text: 'Synthetic task history' });
  seed.close();
  const using = async <T>(run: (store: SqliteSessionStore) => Promise<T>) => {
    const store = open(); try { return await run(store); } finally { store.close(); }
  };
  return { root, dbPath, open, using };
}

async function writer(dbPath: string, sessionId: string) {
  const child = spawn(process.execPath, ['--import', 'tsx', writerModule, storeModule, dbPath, sessionId], {
    stdio: ['pipe', 'pipe', 'pipe'], env: { ...process.env },
  });
  let stderr = '';
  child.stderr.on('data', (chunk) => { stderr += chunk; });
  await new Promise<void>((resolve, reject) => {
    child.stdout.once('data', (chunk) => String(chunk).includes('ready') ? resolve() : reject(new Error(String(chunk))));
    child.once('exit', (code) => reject(new Error(`Writer exited ${code}: ${stderr}`)));
    child.once('error', reject);
  });
  let closed = false;
  return {
    child,
    async close(crash = false) {
      if (closed) return;
      closed = true;
      const exit = once(child, 'exit');
      child.stdin.end(crash ? 'crash\n' : 'close\n');
      const [code, signal] = await exit;
      assert.equal(code, 0, stderr); assert.equal(signal, null);
    },
  };
}

test('two genuine disposable task writers fence root and child deletion; closed owners allow cold durable deletion', async (t) => {
  const f = await fixture(t);
  const first = await writer(f.dbPath, 'task-delete');
  const second = await writer(f.dbPath, 'task-child');
  t.after(async () => { await first.close(); await second.close(); });
  await assert.rejects(f.using((s) => deleteOrvletSession({ sessionStore: s, sessionId: 'task-delete' })), /owning client/);
  await first.close();
  await assert.rejects(f.using((s) => s.deleteIdleSessionTree(id('task-delete'))), /owning client/);
  await second.close();
  const deleted = await f.using((s) => deleteOrvletSession({ sessionStore: s, sessionId: 'task-delete' }));
  assert.deepEqual(new Set(deleted.sessionIds), new Set(['task-delete', 'task-child']));
  await f.using(async (s) => {
    assert.equal(await s.getSession(id('task-delete')), null);
    assert.equal(await s.getSession(id('task-child')), null);
    assert.equal((await s.messages({ sessionID: id('task-delete') })).length, 0);
    assert.ok(await s.getSession(id('task-neighbor')));
    await assert.rejects(s.createSession(session('task-delete', f.root)), /stale writes/);
    await assert.rejects(s.saveMessage({ id: id('late-message'), sessionID: id('task-delete'), role: 'user', agent: 'test', time: { created: 2 } }), /stale writes/);
    await assert.rejects(s.savePart({ id: id('late-part'), sessionID: id('task-delete'), messageID: id('late-message'), type: 'text', text: 'Late synthetic output' }), /stale writes/);
  });
});

test('direct writers and own reused active store are protected; stale dead-process records permit deletion', async (t) => {
  const f = await fixture(t);
  const own = f.open(); t.after(() => own.close());
  await own.getSession(id('task-neighbor'));
  await assert.rejects(own.deleteIdleSessionTree(id('task-neighbor')), /owning client/);
  const child = await writer(f.dbPath, 'task-delete');
  await child.close(true);
  assert.equal((await f.using((s) => s.deleteIdleSessionTree(id('task-delete')))).sessionIds.length, 2);
});

test('remote identities and descendants refuse atomically; linked descendants, settings, audit chain and Git files survive correctly', async (t) => {
  const f = await fixture(t);
  await mkdir(join(f.root, '.git'));
  await writeFile(join(f.root, '.git', 'HEAD'), 'ref: refs/heads/synthetic-worktree\n');
  await writeFile(join(f.root, 'worktree.txt'), 'Owned worktree content');
  await f.using(async (s) => {
    await s.createSession(session('task-remote', f.root));
    await s.createSession(session('remote-child', f.root, 'task-remote', 'ssh:fixture/project'));
  });
  await assert.rejects(f.using((s) => s.deleteIdleSessionTree(id('task-remote'))), /another workspace/);
  await f.using(async (s) => assert.ok(await s.getSession(id('task-delete'))));
  const raw = new DatabaseSync(f.dbPath);
  raw.prepare(`insert into audit_log(seq,time,session_id,kind,tool_name,tool_call_id,outcome,prev_hash,hash)
    values(1,1,'task-delete','approval','SyntheticTool','call-fixture','denied','initial','synthetic-hash')`).run();
  raw.prepare("insert into local_setting(scope,scope_id,namespace,key,value,schema_version,time_created,time_updated) values('global','','test','keep','unchanged',1,1,1)").run();
  raw.close();
  await f.using((s) => s.deleteIdleSessionTree(id('task-delete')));
  const check = new DatabaseSync(f.dbPath);
  assert.equal((check.prepare('select hash from audit_log').get() as { hash: string }).hash, 'synthetic-hash');
  assert.equal((check.prepare("select value from local_setting where namespace='test'").get() as { value: string }).value, 'unchanged');
  check.close();
  assert.equal(await readFile(join(f.root, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/synthetic-worktree\n');
  assert.equal(await readFile(join(f.root, 'worktree.txt'), 'utf8'), 'Owned worktree content');
});

test('normal dashboard command requires exact confirmation, rejects current/remote/ambiguous IDs and performs deletion without a model', async (t) => {
  const f = await fixture(t);
  let prompts = 0;
  const api = {
    listOrvletSessions: (options: any) => f.using((s) => listOrvletSessions({ ...options, sessionStore: s })),
    readOrvletSession: (options: any) => f.using((s) => readOrvletSession({ ...options, sessionStore: s })),
    setOrvletSessionArchived: (options: any) => f.using((s) => setOrvletSessionArchived({ ...options, sessionStore: s })),
    readOrvletUsageStats: (options: any) => f.using((s) => readOrvletUsageStats({ ...options, sessionStore: s })),
    importOrvletTaskBundle: (options: any) => f.using((s) => importOrvletTaskBundle({ ...options, sessionStore: s })),
    deleteOrvletSession: (options: any) => f.using((s) => deleteOrvletSession({ ...options, sessionStore: s })),
  };
  const deps = createTaskCommandDeps({ deps: { cwd: () => f.root, env: { HOME: f.root } }, interactive: true,
    currentSessionId: () => 'task-current', bootstrap: async () => api });
  const center = createCommandCenter({ ...deps, getApp: async () => ({ sessionId: 'task-current', submitPrompt: () => { prompts++; throw new Error('Unexpected model call'); } }) as never });
  const submit = (text: string) => center({ text } as never, {} as never);
  for (const args of ['delete task-delete', 'delete task-delete --yes', 'delete task-delete --confirm extra']) assert.equal(parseTaskArgs(args).kind, 'invalid');
  assert.equal((await submit('/tasks delete task-delete')).exitCode, 1);
  assert.equal((await submit('/tasks delete task-current --confirm')).exitCode, 1);
  assert.equal((await submit('/tasks delete task- --confirm')).exitCode, 1);
  assert.equal((await submit('/tasks delete task-delete --confirm')).exitCode, undefined);
  assert.match((await submit('/tasks --status all')).selection?.items.map((x) => x.id).join(',') ?? '', /task-neighbor/);
  assert.equal((await f.using((s) => s.getSession(id('task-delete')))), null);
  assert.equal(prompts, 0);
  await assert.rejects(deleteOrvletSession({ sessionStore: {} as never, sessionId: 'x' }), /cannot admit/);
});


test('pre-upgrade live WAL client prevents first guard activation; retry after closure preserves old task data', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'orvlet-row1399-legacy-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const dbPath = join(root, 'tasks.db');
  const old = new DatabaseSync(dbPath);
  // Migrations alone leave the connection without deletion admission functions or guards.
  // Keep this real WAL reader open instead of importing a mutable checkout as the old client.
  runSqliteSessionMigrations(old, dbPath, 10);
  old.prepare(`insert into session(id,project_id,slug,title,directory,version,time_created,time_updated)
    values('legacy-root','project-fixture','legacy-root','legacy-root',?,'test',1,1)`).run(root);
  const readLegacy = () => old.prepare("select id from session where id='legacy-root'").get();
  try {
    assert.ok(readLegacy());
    assert.equal((old.prepare('pragma journal_mode').get() as { journal_mode: string }).journal_mode, 'wal');
    assert.equal(old.prepare("select name from pragma_function_list where name='orvlet_task_owner'").get(), undefined);
    assert.equal(old.prepare("select name from sqlite_master where type='trigger' and name glob 'task_admission_*'").get(), undefined);
    assert.throws(() => new SqliteSessionStore({ dbPath, startupLockTimeoutMs: 10 }), /locked|migration/i);
    assert.ok(readLegacy());
  } finally { old.close(); }
  const modern = new SqliteSessionStore({ dbPath });
  try {
    assert.deepEqual(await modern.deleteIdleSessionTree(id('legacy-root')), { sessionIds: ['legacy-root'] });
    assert.equal(await modern.getSession(id('legacy-root')), null);
  } finally { modern.close(); }
});

test('indirect workflow event writer protects parent and activity child without loading either session', async (t) => {
  const f = await fixture(t);
  await f.using(async (s) => {
    await s.createScriptWorkflowRun({ id: 'run-fixture', name: 'Synthetic workflow', cwd: f.root, parentSessionId: id('task-delete'), scriptHash: 'synthetic' });
    await s.createScriptWorkflowActivity({ id: 'activity-fixture', runId: 'run-fixture', callIndex: 0, callPath: '0', type: 'ask', inputHash: 'synthetic' });
    await s.updateScriptWorkflowActivity({ id: 'activity-fixture', childSessionId: id('task-neighbor') });
  });
  const active = f.open();
  try {
    await active.appendScriptWorkflowEvent({ id: 'event-fixture', runId: 'run-fixture', activityId: 'activity-fixture', type: 'synthetic', payload: {} });
    await assert.rejects(f.using((s) => s.deleteIdleSessionTree(id('task-delete'))), /owning client/);
    await assert.rejects(f.using((s) => s.deleteIdleSessionTree(id('task-neighbor'))), /owning client/);
  } finally { active.close(); }
  await f.using((s) => s.deleteIdleSessionTree(id('task-delete')));
});


test('registered Host conversion writer can update content and protects deletion until connection release', async (t) => {
  const f = await fixture(t);
  const { registerTaskStoreConnectionAdmission } = await import('@orvlet/shared/node');
  const db = new DatabaseSync(f.dbPath);
  const lease = registerTaskStoreConnectionAdmission(db);
  try {
    db.prepare('update session set title=? where id=?').run('Synthetic converted title', 'task-delete');
    await assert.rejects(f.using((s) => s.deleteIdleSessionTree(id('task-delete'))), /owning client/);
    const unregistered = new DatabaseSync(f.dbPath);
    assert.throws(() => unregistered.prepare('update session set title=? where id=?'), /no such function/);
    unregistered.close();
  } finally { lease.release(); db.close(); }
  await f.using((s) => s.deleteIdleSessionTree(id('task-delete')));
});
