import assert from "node:assert/strict";
import { EventEmitter } from "node:events";
import type { Socket } from "node:net";
import test from "node:test";
import { HerdEventJournal } from "../packages/services/src/herd/domain/herdEventJournal.ts";
import { createHerdEventJournal } from "../packages/services/src/herd/adapters/herdEventJournal.ts";
import { createHerdSocketSubscriptions } from "../packages/services/src/herd/adapters/herdSocketSubscriptions.ts";
import { PaneStatusTracker, type OrvletPaneView } from "../packages/services/src/herd/app/paneStatusTracker.ts";
import { createHerdIdMap } from "../packages/services/src/herd/domain/herdIds.ts";
import { herdrPushedEventSchema } from "../packages/shared/src/herdr-protocol.ts";
const filter = { subscriptions: [{ type: 'pane.agent_status_changed' }] };

function transport() {
  return Object.assign(new EventEmitter(), {
    destroyed: false, writableEnded: false, writableLength: 0, writes: [] as string[],
    write(line: string) { this.writes.push(line); return true; },
    end() { this.writableEnded = true; this.emit('close'); },
  });
}
function subscriptions(journal: HerdEventJournal, socket = transport(), panes = async () => []) {
  let released = 0;
  const backend = { ids: createHerdIdMap(), eventJournal: journal, panes, read: async () => '', send: async () => {}, report: () => {}, release: () => {}, watch: () => () => {} };
  const api = createHerdSocketSubscriptions({ socket: socket as unknown as Socket, backend, ids: backend.ids,
    write: (value) => socket.write(`${JSON.stringify(value)}\n`), reserveSubscriber: () => () => { released++; } });
  return { api, socket, get released() { return released; } };
}

 test('journal cursors are stream-bound, safe integers, immutable and bounded by event count and bytes', () => {
  const journal = new HerdEventJournal('stream-one', 2);
  for (const status of ['working', 'blocked', 'done']) journal.publish('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: status });
  assert.throws(() => journal.replay('stream-two', 2), /fresh snapshot/);
  for (const cursor of [-1, 0, 4, 1.2, Number.MAX_SAFE_INTEGER + 1]) assert.throws(() => journal.replay('stream-one', cursor), /fresh snapshot/);
  const replay = journal.replay('stream-one', 1);
  assert.deepEqual(replay.map((event) => event.sequence), [2, 3]);
  assert.ok(Object.isFrozen(replay[0])); assert.ok(Object.isFrozen(replay[0]!.data));
  assert.equal(herdrPushedEventSchema.safeParse(replay[0]).success, true);
  assert.equal(herdrPushedEventSchema.safeParse({ ...replay[0], sequence: 1.5 }).success, false);
  const bytes = new HerdEventJournal('stream-byte', 10, 10);
  bytes.publish('pane.created', { pane_id: 'w1:p1' });
  assert.throws(() => bytes.replay('stream-byte', 0), /fresh snapshot/);
  assert.deepEqual(bytes.replay('stream-byte', 1), []);
});

test('reconnect replays original sequences before live events, all after acknowledgement, with one release', async () => {
  const journal = new HerdEventJournal('stream-one');
  journal.publish('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: 'working' });
  const f = subscriptions(journal); let ack: (() => void) | undefined;
  await f.api.subscribe({ ...filter, stream_id: 'stream-one', after_sequence: 0 }, 'sub', (cb) => { ack = cb; });
  journal.publish('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: 'blocked' });
  assert.equal(f.socket.writes.length, 0);
  ack!(); journal.publish('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: 'done' });
  assert.deepEqual(f.socket.writes.map((line) => JSON.parse(line).sequence), [1, 2, 3]);
  f.api.close(); f.api.close();
  journal.publish('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: 'idle' });
  assert.equal(f.socket.writes.length, 3); assert.equal(f.released, 1);
});

test('retention loss and malformed cursors/filters refuse admission and release the subscriber slot', async () => {
  const journal = new HerdEventJournal('stream-one', 1);
  journal.publish('pane.created', { pane_id: 'w1:p1' }); journal.publish('pane.closed', { pane_id: 'w1:p1' });
  for (const params of [ { ...filter, stream_id: 'stream-one', after_sequence: 0 }, { ...filter, stream_id: 'foreign', after_sequence: 2 } ]) {
    const f = subscriptions(journal);
    await assert.rejects(f.api.subscribe(params, 'sub', () => {}), (e: any) => e.code === 'events_lost');
    assert.equal(f.released, 1); assert.equal(f.socket.writes.length, 0); f.api.close();
  }
  for (const params of [{ ...filter, after_sequence: '2' }, { ...filter, stream_id: 'stream-one' }, { subscriptions: [null] }]) {
    const f = subscriptions(journal);
    await assert.rejects(f.api.subscribe(params, 'sub', () => {}), (e: any) => e.code === 'invalid_params');
    assert.equal(f.released, 1); f.api.close();
  }
});

test('overflow closes a subscriber with events_lost; a fresh cursor reconnects without false historical replay', async () => {
  const journal = new HerdEventJournal('stream-one'); const f = subscriptions(journal); let ack: (() => void) | undefined;
  await f.api.subscribe(filter, 'sub', (cb) => { ack = cb; }); ack!();
  f.socket.writableLength = 1024 * 1024;
  journal.publish('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: 'done' });
  assert.equal(JSON.parse(f.socket.writes[0]!).error.code, 'events_lost'); assert.equal(f.released, 1);
  const next = subscriptions(journal); const cursor = journal.cursor(); let nextAck: (() => void) | undefined;
  await next.api.subscribe({ ...filter, stream_id: cursor.stream_id, after_sequence: cursor.sequence }, 'next', (cb) => { nextAck = cb; }); nextAck!();
  journal.publish('pane.agent_status_changed', { pane_id: 'w1:p1', agent_status: 'idle' });
  assert.deepEqual(next.socket.writes.map((line) => JSON.parse(line).sequence), [2]); next.api.close();
});

test('a server journal keeps one watcher through disconnected clients and closes with its owner', async () => {
  let pane: OrvletPaneView = { terminalId: '1', workspaceKey: '/synthetic', cwd: '/synthetic', agent: 'claude', status: 'working', title: null };
  let listener: ((panes: OrvletPaneView[]) => void) | undefined; let watches = 0; let stops = 0;
  const owner = await createHerdEventJournal({ ids: createHerdIdMap(), panes: async () => [pane], read: async () => '', send: async () => {}, report: () => {}, release: () => {}, watch: (cb) => { watches++; listener = cb; return () => { stops++; }; } });
  const cursor = owner.journal.cursor();
  for (const status of ['blocked', 'done', 'idle'] as const) { pane = { ...pane, status }; listener!([pane]); }
  assert.deepEqual(owner.journal.replay(cursor.stream_id, cursor.sequence).map((event) => event.data.agent_status), ['blocked', 'done', 'idle']);
  owner.close(); owner.close(); listener!([{ ...pane, status: 'working' }]);
  assert.equal(watches, 1); assert.equal(stops, 1); assert.equal(owner.journal.cursor().sequence, 3);
});

function trackerFixture() {
  let data: ((text: string) => void) | undefined;
  let now = 1;
  const tracker = new PaneStatusTracker({ listPanes: () => [{ terminalId: '1', workspaceKey: '/synthetic', cwd: '/synthetic', pid: 42, raw: '', cols: 80, rows: 20 }],
    onDynamicData: (_, cb) => { data = cb; return { dispose() {} }; }, visibleLines: () => [], renderScreen: async () => [], foregroundCommand: async () => 'claude', setInterval: () => ({ cancel() {} }), now: () => now });
  return { tracker, send: (text: string) => data!(text), tick: () => now++ };
}

test('explicit report transitions within one sample interval reach the journal immediately with fresh report precedence', async () => {
  const f = trackerFixture();
  const owner = await createHerdEventJournal({ ids: createHerdIdMap(), panes: () => f.tracker.sample(), watch: (cb) => f.tracker.watch(cb), read: async () => '', send: async () => {}, report: (id, report) => f.tracker.report(id, report), release: (id, source) => f.tracker.release(id, source) });
  await f.tracker.sample(); const cursor = owner.journal.cursor();
  for (const state of ['working', 'blocked', 'idle'] as const) f.tracker.report('1', { source: 'synthetic', agent: 'claude', state, at: 1 });
  assert.deepEqual(owner.journal.replay(cursor.stream_id, cursor.sequence).map((event) => event.data.agent_status), ['working', 'blocked', 'idle']);
  f.send('\x1b]9;Orvlet: the turn finished.\x07');
  assert.equal(f.tracker.current()[0]?.status, 'idle'); owner.close();
});

test('multiple recognized notifications in one data packet retain every immediate transition', async () => {
  const f = trackerFixture(); const states: string[] = []; const stop = f.tracker.watch((panes) => { if (panes[0]) states.push(panes[0].status); });
  await f.tracker.sample(); const before = states.length;
  f.send('\x1b]9;Orvlet: approval needed.\x07\x1b]9;Orvlet: the turn finished.\x07');
  assert.deepEqual(states.slice(before), ['blocked', 'done']);
  stop(); const count = states.length; f.send('\x1b]9;Orvlet: approval needed.\x07'); assert.equal(states.length, count);
});


test('a delayed screen classification preserves newer notifications on subsequent samples', async () => {
  let data!: (text: string) => void;
  let resolveScreen!: (lines: string[]) => void;
  let screenStarted!: () => void;
  let delay = false;
  const tracker = new PaneStatusTracker({ listPanes: () => [{ terminalId: '1', workspaceKey: '/synthetic', cwd: '/synthetic', pid: 42, raw: '', cols: 80, rows: 20 }],
    onDynamicData: (_, cb) => { data = cb; return { dispose() {} }; }, visibleLines: () => [],
    renderScreen: async () => delay ? new Promise<string[]>((resolve) => { resolveScreen = resolve; screenStarted(); }) : ['✻ Thinking… (3s · esc to interrupt)'],
    foregroundCommand: async () => 'claude', setInterval: () => ({ cancel() {} }), now: () => 1 });
  const stop = tracker.watch(() => {}); await tracker.sample();
  data('\x1b]9;Orvlet: approval needed.\x07');
  assert.equal(tracker.current()[0]?.status, 'blocked');
  delay = true; const started = new Promise<void>((resolve) => { screenStarted = resolve; });
  const sample = tracker.sample(); await started;
  data('\x1b]9;Orvlet: the turn finished.\x07');
  assert.equal(tracker.current()[0]?.status, 'done');
  resolveScreen(['✻ Thinking… (3s · esc to interrupt)']); await sample;
  delay = false; await tracker.sample();
  assert.equal(tracker.current()[0]?.status, 'done'); stop();
});

test('a retired pane owner cannot publish notifications before the next reconciliation', async () => {
  let pid = 42; let data!: (text: string) => void;
  const states: string[] = [];
  const tracker = new PaneStatusTracker({ listPanes: () => [{ terminalId: '1', workspaceKey: '/synthetic', cwd: '/synthetic', pid, raw: '', cols: 80, rows: 20 }],
    onDynamicData: (_, cb) => { data = cb; return { dispose() {} }; }, visibleLines: () => [], renderScreen: async () => ['✻ Thinking… (3s · esc to interrupt)'],
    foregroundCommand: async () => 'claude', setInterval: () => ({ cancel() {} }), now: () => 1 });
  const stop = tracker.watch((panes) => { if (panes[0]) states.push(panes[0].status); }); await tracker.sample();
  const before = states.length; pid = 43; data('\x1b]9;Orvlet: the turn finished.\x07');
  assert.equal(states.length, before); assert.equal(tracker.current()[0]?.status, 'working'); stop();
});
