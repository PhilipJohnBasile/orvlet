// specs/ssh-remote-workspaces.md ("Reclaiming live keeper PTYs and scrollback"):
// Reclaiming live abandoned in-process node-pty sessions with buffered scrollback,
// handle rotation, workspace identity isolation, and clean exit delivery without an external terminalHost.
// Run with: pnpm exec tsx --test packages/services/test/terminalLocalReclaim.test.ts
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { after } from "node:test";
import { createTerminalService } from "../src/terminal/terminalService.js";
import type { ISettingService } from "../src/setting/setting.js";

const SCRATCH = mkdtempSync(join(tmpdir(), "orvlet-local-reclaim-"));
const originalEnv = {
  HOME: process.env.HOME,
  ENV: process.env.ENV,
  PS1: process.env.PS1,
  PATH: process.env.PATH,
  SHELL: process.env.SHELL,
};
process.env.HOME = SCRATCH;
process.env.ENV = "";
process.env.PS1 = "reclaim$ ";
process.env.PATH = "/usr/bin:/bin:/usr/sbin:/sbin";
process.env.SHELL = "/bin/sh";

const createdServices = new Set<ReturnType<typeof createTerminalService>>();

function makeService() {
  const settingService = {
    get: async () => ({
      terminalKeepRunningAfterQuit: false,
      terminalInheritSystemProfile: false,
      terminalShellIntegration: false,
    }),
  } as unknown as ISettingService;
  const service = createTerminalService({ settingService });
  createdServices.add(service);
  return service;
}

async function waitFor(predicate: () => boolean, label: string, timeoutMs = 8_000): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  assert.fail(`timed out waiting for ${label}`);
}

after(() => {
  for (const service of createdServices) {
    try {
      service.disposeAll();
    } catch {
      // Already disposed.
    }
  }
  for (const [key, value] of Object.entries(originalEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  rmSync(SCRATCH, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

test("reclaims a live abandoned in-process PTY with scrollback, prevents duplicates, and handles subsequent live I/O and exit", async () => {
  const service = makeService();
  const workspaceKey = "remote:ssh:alice@host-a:22:/repo/app";
  const created = await service.create({
    cols: 80,
    rows: 24,
    cwd: SCRATCH,
    workspaceKey,
  });

  let initialLive = "";
  const dataSub1 = service.onDynamicData(created.id)((chunk) => {
    initialLive += chunk;
  });
  const exitSub1 = service.onDynamicExit(created.id)(() => undefined);

  assert.equal(await service.rename({ id: created.id, name: "Build shell" }), "Build shell");
  await service.write({ id: created.id, data: "echo BEFORE_DROP_$((100+11))\n" });
  await waitFor(() => initialLive.includes("BEFORE_DROP_111"), "initial output before disconnect");

  // An attached terminal is not offered for reclamation.
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey }), { unattached: 0 });

  // Schedule output (computed via arithmetic so the echoed command does not match the marker)
  // to arrive after the RPC client disconnects, then drop subscriptions.
  await service.write({ id: created.id, data: "(sleep 0.15; echo WHILE_AWAY_$((200+22))) &\n" });
  dataSub1.dispose();
  exitSub1.dispose();

  await waitFor(
    () =>
      service
        .listPaneSnapshots()
        .some((pane) => pane.terminalId === created.id && pane.raw.includes("WHILE_AWAY_222")),
    "output emitted while abandoned",
  );
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey }), { unattached: 1 });

  // Reattach: reclaims the live PTY, rotates the handle, and returns retained scrollback.
  const reclaimed = await service.create({
    cols: 100,
    rows: 30,
    cwd: SCRATCH,
    workspaceKey,
    reattach: true,
  });
  assert.notEqual(reclaimed.id, created.id, "reclaiming rotates the terminal handle");
  assert.equal(reclaimed.title, "Build shell");
  assert.ok(reclaimed.restored, "reattached terminal includes restored scrollback");
  assert.equal(reclaimed.restored.exited, null);
  assert.match(reclaimed.restored.scrollback, /^\u001b\[0m/);
  assert.match(reclaimed.restored.scrollback, /BEFORE_DROP_111/);
  assert.match(reclaimed.restored.scrollback, /WHILE_AWAY_222/);

  // Abandoned flag is immediately reset so nothing else can double-claim it.
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey }), { unattached: 0 });

  // Stale handle operations cannot write to or kill the reclaimed PTY.
  await assert.rejects(service.write({ id: created.id, data: "echo STALE\n" }), /Terminal not found/);
  await service.dispose({ id: created.id });

  let liveAfterReclaim = "";
  const exitsAfterReclaim: number[] = [];
  const dataSub2 = service.onDynamicData(reclaimed.id)((chunk) => {
    liveAfterReclaim += chunk;
  });
  const exitSub2 = service.onDynamicExit(reclaimed.id)((code) => {
    exitsAfterReclaim.push(code);
  });

  // Scrollback already delivered in `restored.scrollback` must not be replayed again on subscribe.
  await new Promise((resolve) => setTimeout(resolve, 100));
  assert.equal(liveAfterReclaim.includes("WHILE_AWAY_222"), false, "no duplicate replay of disconnected output");

  await service.write({ id: reclaimed.id, data: "echo AFTER_RECLAIM_$((300+33))\n" });
  await waitFor(() => liveAfterReclaim.includes("AFTER_RECLAIM_333"), "live output after reclaim");
  // Computed marker appears exactly once in output; duplicate node-pty listeners would double it.
  assert.equal(
    liveAfterReclaim.match(/AFTER_RECLAIM_333/g)?.length ?? 0,
    1,
    `expected computed output once, got ${JSON.stringify(liveAfterReclaim)}`,
  );

  // Second disconnect/reattach cycle preserves cumulative scrollback and still delivers exit cleanly.
  dataSub2.dispose();
  exitSub2.dispose();
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey }), { unattached: 1 });

  const reclaimedAgain = await service.create({
    cols: 100,
    rows: 30,
    cwd: SCRATCH,
    workspaceKey,
    reattach: true,
  });
  assert.notEqual(reclaimedAgain.id, reclaimed.id);
  assert.match(reclaimedAgain.restored?.scrollback ?? "", /BEFORE_DROP_111/);
  assert.match(reclaimedAgain.restored?.scrollback ?? "", /WHILE_AWAY_222/);
  assert.match(reclaimedAgain.restored?.scrollback ?? "", /AFTER_RECLAIM_333/);

  const finalExits: number[] = [];
  const dataSub3 = service.onDynamicData(reclaimedAgain.id)(() => undefined);
  const exitSub3 = service.onDynamicExit(reclaimedAgain.id)((code) => {
    finalExits.push(code);
  });
  await service.write({ id: reclaimedAgain.id, data: "exit 7\n" });
  await waitFor(() => finalExits.length === 1, "clean exit after reclaim");
  assert.deepEqual(finalExits, [7]);
  assert.deepEqual(exitsAfterReclaim, [], "disposed prior exit listener received nothing");
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey }), { unattached: 0 });
  dataSub3.dispose();
  exitSub3.dispose();
  service.disposeAll();
});

test("enforces strict workspace identity isolation even when two workspaces share the same cwd", async () => {
  const service = makeService();
  const workspaceA = "remote:ssh:alice@host-a:22:/repo/shared";
  const workspaceB = "remote:ssh:alice@host-b:22:/repo/shared";
  const localWorkspace = SCRATCH;

  const terminalA = await service.create({
    cols: 80,
    rows: 24,
    cwd: SCRATCH,
    workspaceKey: workspaceA,
  });
  let outputA = "";
  const subA = service.onDynamicData(terminalA.id)((chunk) => {
    outputA += chunk;
  });
  await service.write({ id: terminalA.id, data: "echo ONLY_HOST_A\n" });
  await waitFor(() => outputA.includes("ONLY_HOST_A"), "workspace A output");
  subA.dispose();

  // Different workspace identity (or local path-only workspace) with identical cwd cannot list or reclaim A's PTY.
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey: workspaceB }), { unattached: 0 });
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey: localWorkspace }), { unattached: 0 });
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey: workspaceA }), { unattached: 1 });

  const terminalB = await service.create({
    cols: 80,
    rows: 24,
    cwd: SCRATCH,
    workspaceKey: workspaceB,
    reattach: true,
  });
  assert.equal(terminalB.restored, undefined, "workspace B starts a fresh shell instead of claiming A's PTY");
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey: workspaceA }), { unattached: 1 });

  const reclaimedA = await service.create({
    cols: 80,
    rows: 24,
    cwd: SCRATCH,
    workspaceKey: workspaceA,
    reattach: true,
  });
  assert.match(reclaimedA.restored?.scrollback ?? "", /ONLY_HOST_A/);
  service.disposeAll();
});

test("reclaims multiple abandoned PTYs oldest-first without concurrent double-claim and marks unsubscribed PTYs abandoned on detachLocalClient", async () => {
  const service = makeService();
  const workspaceKey = "remote:ssh:alice@host-a:22:/repo/multi";

  const first = await service.create({ cols: 80, rows: 24, cwd: SCRATCH, workspaceKey });
  let firstOut = "";
  const firstSub = service.onDynamicData(first.id)((chunk) => {
    firstOut += chunk;
  });
  await service.write({ id: first.id, data: "echo TAB_ONE\n" });
  await waitFor(() => firstOut.includes("TAB_ONE"), "first tab output");
  // Ensure distinct createdAt ordering.
  await new Promise((resolve) => setTimeout(resolve, 15));

  // Second tab never subscribed to onDynamicData before the peer disconnected.
  const second = await service.create({ cols: 80, rows: 24, cwd: SCRATCH, workspaceKey });
  await service.write({ id: second.id, data: "echo TAB_TWO\n" });
  await waitFor(
    () => service.listPaneSnapshots().some((pane) => pane.terminalId === second.id && pane.raw.includes("TAB_TWO")),
    "second tab output",
  );

  firstSub.dispose();
  service.detachLocalClient();
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey }), { unattached: 2 });

  const [claim1, claim2] = await Promise.all([
    service.create({ cols: 80, rows: 24, cwd: SCRATCH, workspaceKey, reattach: true }),
    service.create({ cols: 80, rows: 24, cwd: SCRATCH, workspaceKey, reattach: true }),
  ]);
  assert.notEqual(claim1.id, claim2.id);
  assert.match(claim1.restored?.scrollback ?? "", /TAB_ONE/);
  assert.match(claim2.restored?.scrollback ?? "", /TAB_TWO/);
  assert.deepEqual(await service.listBackgroundTerminals({ workspaceKey }), { unattached: 0 });
  service.disposeAll();
});
