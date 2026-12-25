// One blinded batch. Never scores, retries a subject, executes target weights or reads answer files.
import assert from 'node:assert/strict';
import { verifyNativeRead } from './read3012-native-proof.mjs';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { mkdir, readFile, writeFile, readdir, realpath, stat } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { createInterface } from 'node:readline';
import { createAcpHome } from '../../apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts';
import { launchDesktop, quitDesktop, waitFor, sourceElectronExecutable } from './desktop-acceptance-helpers.mjs';
import './app-tree-guard.mjs';

const root = fileURLToPath(new URL('../..', import.meta.url));
const appPath = join(root, 'packages/desktop');
const out = process.env.ORVLET_TEST_OUT_DIR;
assert.ok(out);
await mkdir(out, { recursive: true });
const vendorHome = process.env.HOME;
const codexHome = process.env.CODEX_HOME;
assert.ok(vendorHome);
const codex = '/opt/homebrew/bin/codex';
const report = { startedAt: new Date().toISOString(), scope: 'One blinded READ-3012 batch; parent scoring pending', subjects: [], errors: [], account: null, model: null, passed: false };
const save = () => writeFile(join(out, 'receipt.json'), JSON.stringify(report, null, 2));
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
async function hash(path) { const h = createHash('sha256'); for await (const b of createReadStream(path)) h.update(b); return h.digest('hex'); }
async function files(path) {
  const info = await stat(path);
  if (!info.isDirectory()) return [path];
  const result = [];
  for (const entry of await readdir(path, { withFileTypes: true })) {
    if (entry.isDirectory()) result.push(...await files(join(path, entry.name)));
    else if (entry.isFile()) result.push(join(path, entry.name));
  }
  return result;
}
const pins = [...new Set([
  fileURLToPath(import.meta.url), fileURLToPath(new URL('./read3012-native-proof.mjs', import.meta.url)), process.execPath, await realpath(codex), ...await files(resolve(sourceElectronExecutable(), '../..')),
  join(root, 'tests/fixtures/desktop-acceptance-helpers.mjs'), join(root, 'tests/fixtures/app-tree-guard.mjs'),
  join(root, 'apps/orvlet-cli/packages/bootstrap/test/acp-harness.ts'),
  join(root, 'apps/orvlet-cli/packages/adapters/src/external-agent/codex-app-server-driver.ts'),
  join(root, 'apps/orvlet-cli/packages/core/src/runtime/methods/external-agent-turn.ts'),
  join(appPath, 'package.json'), ...await files(join(appPath, 'out')),
  ...await files(join(appPath, 'bundled-agents/darwin-arm64/orvlet')),
])].sort();
async function manifest(name) {
  const values = [];
  for (const path of pins) values.push({ path, sha256: await hash(path), bytes: (await stat(path)).size });
  await writeFile(join(out, name), JSON.stringify(values, null, 2)); return values;
}
const before = await manifest('executed-inputs-before.json');
report.source = { worktreeHead: spawnSync('git', ['rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), appHead: spawnSync('git', ['-C', root, 'rev-parse', 'HEAD'], { encoding: 'utf8' }).stdout.trim(), appStatus: spawnSync('git', ['-C', root, 'status', '--short'], { encoding: 'utf8' }).stdout };
assert.equal(report.source.worktreeHead, process.env.ORVLET_READ3012_EXPECT_HEAD, 'Pin the current parent source head explicitly');
const prompts = [];
for (const subject of ['a', 'b']) {
  const path = join(root, `docs/parity-workstreams/receipts/w156-20261102/3012/evidence/read-${subject}-v6/prompt.txt`);
  const raw = await readFile(path);
  await writeFile(join(out, `read-${subject}-input.txt`), raw, { flag: 'wx' });
  prompts.push({ subject, path, sha256: digest(raw), bytes: raw.length, text: raw.toString('utf8') });
}
await writeFile(join(out, 'inputs-frozen.json'), JSON.stringify({ frozenAt: new Date().toISOString(), prompts: prompts.map(({ text: _text, ...p }) => p) }, null, 2), { flag: 'wx' });
const status = spawnSync(codex, ['login', 'status'], { encoding: 'utf8', timeout: 30000, env: { ...process.env, HOME: vendorHome, ...(codexHome ? { CODEX_HOME: codexHome } : {}) } });
report.account = { command: 'codex login status', status: status.status, stdout: status.stdout, stderr: status.stderr };
await save();
assert.equal(status.status, 0, 'Existing owner account unavailable; stop without any subject request');
const fixture = await createAcpHome(1);
report.home = fixture.home; report.workspace = fixture.workspace;
const catalog = await nativeRead(null, 'model/list');
await writeFile(join(out, 'public-model-catalog.json'), JSON.stringify(catalog, null, 2));
const advertised = (catalog.result?.data ?? []).filter(row => row.hidden !== true).map(row => row.model);
report.model = ['gpt-6.2-astra', 'gpt-6-astra'].find(model => advertised.includes(model));
assert.ok(report.model, 'No preferred stronger advertised Codex reader; stop before subject requests');
report.modelSelection = 'Explicit isolated catalog command arguments using native --config model, validated against public model/list';
await writeFile(join(fixture.home, '.orvlet/cli/external-agents.json'), JSON.stringify({ version: 1, agents: [{ id: 'read3012-codex', title: 'Codex READ-3012 blinded reader', command: codex, args: ['app-server', '--config', `model="${report.model}"`, '--listen', 'stdio://'], protocol: 'codex-app-server', envValues: { HOME: vendorHome, ...(codexHome ? { CODEX_HOME: codexHome } : {}) } }] }));
await writeFile(join(fixture.home, '.orvlet/v2/setting.json'), JSON.stringify({ chromiumHardwareAcceleration: false, computerUseEnabled: false, browserUseChromeEnabled: false, companionPetEnabled: false, voiceInputEnabled: false, settingsSyncFirstRunPromptHandled: true, themePreference: 'orvlet-light', confirmQuitWhileRunning: false, lastWorkspaceSession: [{ kind: 'local', workspacePath: fixture.workspace, workspacePurpose: 'project' }], recentProjects: [fixture.workspace] }));
Object.assign(fixture.env, { ORVLET_DISABLE_ORVLET_ENGINE: '1', ORVLET_DISABLE_FOUNDATION_MODELS_BRIDGE: '1', ORVLET_DISABLE_FIXED_REMOTE_DEBUGGING_PORT: '1', ORVLET_LOCAL_RUNTIME_DETECTION: 'off' });

function stored() {
  const db = new DatabaseSync(join(fixture.home, '.orvlet/sessions.db'), { readOnly: true });
  try { return { sessions: db.prepare('select * from session').all(), messages: db.prepare('select * from message order by session_id,sequence').all(), parts: db.prepare('select * from part order by session_id,sequence').all(), entries: db.prepare('select * from session_entry').all(), inputs: db.prepare('select * from session_input').all() }; } finally { db.close(); }
}
async function nativeRead(id, method = 'thread/read') {
  const child = spawn(codex, ['app-server', '--listen', 'stdio://'], { env: { ...fixture.env, HOME: vendorHome, ...(codexHome ? { CODEX_HOME: codexHome } : {}) }, stdio: ['pipe', 'pipe', 'pipe'] });
  const pending = new Map(); let next = 1;
  const lines = createInterface({ input: child.stdout });
  lines.on('line', line => { try { const value = JSON.parse(line); if (pending.has(value.id)) { pending.get(value.id)(value); pending.delete(value.id); } } catch {} });
  child.stderr.resume();
  async function rpc(method, params) {
    const requestId = next++;
    return await Promise.race([new Promise(resolve => { pending.set(requestId, resolve); child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: requestId, method, params }) + '\n'); }), new Promise((_, reject) => { const t = setTimeout(() => reject(new Error(`Native read timeout: ${method}`)), 30000); t.unref(); })]);
  }
  try {
    const initialized = await rpc('initialize', { clientInfo: { name: 'read3012-receipt', version: '1' } }); assert.ok(!initialized.error, JSON.stringify(initialized.error));
    child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'initialized' }) + '\n');
    const read = await rpc(method, method === 'model/list' ? {} : { threadId: id, includeTurns: true }); assert.ok(!read.error, JSON.stringify(read.error)); return read;
  } finally { child.stdin.end(); child.kill('SIGTERM'); lines.close(); }
}

let app, page;
try {
  ({ app, page } = await launchDesktop(fixture, 'READ-3012 blinded Codex', { developmentAppPath: appPath, allowGpu: false, localRuntimeDetection: 'off' }));
  const composer = () => page.getByTestId('v4-composer-input').filter({ visible: true }).first();
  const activeId = async () => ((await page.locator('[data-testid^="task-item-"][aria-current="page"]').first().getAttribute('data-testid').catch(() => '')) ?? '').replace(/^task-item-/, '');
  async function choose() {
    const trigger = page.getByTestId('v4-composer-external-agent-trigger').filter({ visible: true }).first();
    if (!(await trigger.count())) await page.getByTestId('v4-composer-options').filter({ visible: true }).first().click();
    await trigger.click();
    await page.getByTestId('v4-composer-external-agent-item-read3012-codex').click();
    const separateWorktree = page.getByTestId('v4-composer-external-agent-worktree');
    if (!(await separateWorktree.isVisible().catch(() => false))) {
      await page.getByTestId('v4-composer-options').filter({ visible: true }).first().click();
      await page.getByTestId('v4-composer-external-agent-trigger').filter({ visible: true }).first().click();
    }
    await separateWorktree.waitFor({ state: 'visible' });
    if ((await separateWorktree.getAttribute('aria-checked')) !== 'false') await separateWorktree.click();
    assert.equal(await separateWorktree.getAttribute('aria-checked'), 'false', 'No worktree setup tool is allowed in this reader proof');
    await page.keyboard.press('Escape'); await page.keyboard.press('Escape');
    return { options: advertised.map(id => ({ id })) };
  }
  for (const input of prompts) {
    const subject = { subject: input.subject, inputHash: input.sha256, requests: 0, startedAt: new Date().toISOString() };
    report.subjects.push(subject); await save();
    if (input.subject === 'b') {
      await page.getByTestId('conversation-new-task').filter({ visible: true }).first().click();
      await composer().waitFor({ state: 'visible' });
    }
    const { options } = await choose();
    await writeFile(join(out, `read-${input.subject}-catalog.json`), JSON.stringify(options, null, 2));
    assert.ok(options.some(option => option.id === report.model), 'Per-instance model must be advertised');
    subject.options = { source: report.modelSelection, commandModel: report.model };
    subject.model = report.model;
    await page.screenshot({ path: join(out, `read-${input.subject}-before-request.png`) });
    const pre = stored();
    assert.equal(pre.entries.filter(row => row.type === 'ai_run').length, input.subject === 'a' ? 0 : 1, 'Exactly one subject run per fresh conversation');
    await composer().fill(input.text); await composer().press('Escape');
    subject.requests = 1; subject.sentAt = new Date().toISOString(); await save();
    await page.getByTestId('v4-composer-send').filter({ visible: true }).first().click();
    subject.taskId = await waitFor(async () => { const id = await activeId(); return id && id !== 'draft' ? id : false; }, 'subject task id');
    await waitFor(async () => {
      const data = stored();
      const parts = data.parts.filter(row => row.session_id === subject.taskId).map(row => JSON.parse(row.data));
      assert.ok(!parts.some(part => part.type === 'tool'), 'Tool invocation observed: batch stops without approval');
      const runs = data.entries.filter(row => row.type === 'ai_run' && row.session_id === subject.taskId).map(row => JSON.parse(row.data));
      assert.equal(runs.length, Math.min(1, runs.length));
      const run = runs.at(-1);
      if (run && run.status !== 'running') { subject.run = run; return true; }
      return false;
    }, 'one actual Codex subject response', 600000);
    subject.endedAt = new Date().toISOString();
    const data = stored();
    await writeFile(join(out, `read-${input.subject}-app-records.json`), JSON.stringify(data, null, 2), { flag: 'wx' });
    const binding = data.entries.filter(row => row.session_id === subject.taskId && row.type === 'external_agent').map(row => JSON.parse(row.data)).at(-1);
    subject.binding = binding;
    assert.ok(binding?.acpSessionId, 'Actual native Codex identity must be persisted');
    subject.nativeThreadId = binding.acpSessionId;
    const read = await nativeRead(subject.nativeThreadId);
    await writeFile(join(out, `read-${input.subject}-native-thread-read.json`), JSON.stringify(read, null, 2), { flag: 'wx' });
    const nativePath = read.result?.thread?.path;
    assert.ok(nativePath && nativePath.includes(subject.nativeThreadId), 'Read only the native record for this new test thread');
    subject.nativeRecordPath = nativePath;
    const rawNative = await readFile(nativePath);
    await writeFile(join(out, `read-${input.subject}-native-events.jsonl`), rawNative, { flag: 'wx' });
    const parts = data.parts.filter(row => row.session_id === subject.taskId).map(row => ({ ...row, parsed: JSON.parse(row.data) }));
    const messages = data.messages.filter(row => row.session_id === subject.taskId).map(row => ({ ...row, parsed: JSON.parse(row.data) }));
    const assistantIds = messages.filter(row => row.parsed.role === 'assistant').map(row => row.id);
    const output = parts.filter(row => assistantIds.includes(row.message_id) && row.parsed.type === 'text').map(row => row.parsed.text ?? '').join('\n');
    await writeFile(join(out, `read-${input.subject}-output.txt`), output, { flag: 'wx' });
    subject.outputHash = digest(output); subject.nativeEventsHash = digest(rawNative);
    await page.screenshot({ path: join(out, `read-${input.subject}-response.png`) });
    await save();
    assert.equal(subject.run.status, 'completed', 'Failed request retained; no retry');
  }
  assert.notEqual(report.subjects[0].taskId, report.subjects[1].taskId);
  assert.notEqual(report.subjects[0].nativeThreadId, report.subjects[1].nativeThreadId);
  const frozen = { frozenAt: new Date().toISOString(), scoring: 'NOT RUN - parent only after freeze', subjects: report.subjects.map(({ subject, taskId, nativeThreadId, outputHash, nativeEventsHash }) => ({ subject, taskId, nativeThreadId, outputHash, nativeEventsHash })) };
  await writeFile(join(out, 'OUTPUTS-FROZEN.json'), JSON.stringify(frozen, null, 2), { flag: 'wx' });
  report.outputFreeze = frozen;
  // Mechanical event checks only, after raw output freeze. No answer or membership scoring.
  for (const subject of report.subjects) {
    const events = (await readFile(join(out, `read-${subject.subject}-native-events.jsonl`), 'utf8')).trim().split('\n').map(line => JSON.parse(line));
    const thread = JSON.parse(await readFile(join(out, `read-${subject.subject}-native-thread-read.json`), 'utf8')).result.thread;
    const output = await readFile(join(out, `read-${subject.subject}-output.txt`), 'utf8');
    const input = prompts.find(item => item.subject === subject.subject).text;
    subject.noTools = verifyNativeRead(events, thread, report.model, { threadId: subject.nativeThreadId, effort: 'low', output, prompt: input.slice(0, -1) });
    const contexts = events.filter(event => event.type === 'turn_context').map(event => event.payload);
    subject.nativeModels = contexts.map(context => context.model);
    assert.ok(subject.nativeModels.includes(report.model), 'Native event model must match explicit public choice');
    await writeFile(join(out, `read-${subject.subject}-instructions-and-context.json`), JSON.stringify(events.filter(event => event.type === 'session_meta' || event.type === 'turn_context' || (event.type === 'response_item' && ['system', 'developer', 'user'].includes(event.payload?.role))), null, 2));
  }
  report.passed = true;
} catch (error) {
  report.errors.push({ message: error.message, stack: error.stack, at: new Date().toISOString() });
  if (page) { await page.screenshot({ path: join(out, 'failure.png') }).catch(() => {}); await writeFile(join(out, 'failure-visible.txt'), await page.locator('body').innerText().catch(() => '')); }
  try { await writeFile(join(out, 'failure-app-records.json'), JSON.stringify(stored(), null, 2)); } catch {}
  process.exitCode = 1;
} finally {
  if (app) await quitDesktop(app).catch(error => report.errors.push({ quit: error.message }));
  const after = await manifest('executed-inputs-after.json');
  report.executedInputsUnchanged = JSON.stringify(before) === JSON.stringify(after);
  report.endedAt = new Date().toISOString();
  await save(); console.log('READ3012 RESULT ' + JSON.stringify({ passed: report.passed, errors: report.errors, outputFreeze: report.outputFreeze, out }));
}
