// Run with: pnpm exec tsx --test tests/update-preload-validation.row979.test.ts
// specs/manual-in-app-updates.md: update IPC responses must be schema-validated at the preload boundary.
import assert from "node:assert/strict";
import { readFile } from "node:fs/promises";
import { test } from "node:test";
import { PlatformChannels } from "../packages/shared/src/channels.ts";
import { createUpdateIpcBridge } from "../packages/desktop/src/preload/updateIpcResponseValidation.ts";

const checkResult = {
  status: "available",
  currentVersion: "1.0.0",
  checkedAt: "2026-09-30T12:00:00.000Z",
  version: "1.1.0",
  publishedAt: "2026-09-30",
  size: 4096,
  fileName: "Orvlet-1.1.0.dmg",
};
const downloadResult = { ok: true, path: "/Users/test/Downloads/Orvlet.dmg", version: "1.1.0" };

test("update preload bridge calls each Main channel once and returns validated results", async () => {
  const calls: Array<[string, ...unknown[]]> = [];
  const bridge = createUpdateIpcBridge(async (channel, ...args) => {
    calls.push([channel, ...args]);
    return channel === PlatformChannels.UpdatesCheck ? checkResult : downloadResult;
  });

  assert.deepEqual(await bridge.checkForUpdates(), checkResult);
  assert.deepEqual(await bridge.checkForUpdates(), checkResult);
  assert.deepEqual(await bridge.downloadUpdate(), downloadResult);
  assert.deepEqual(calls, [
    [PlatformChannels.UpdatesCheck, "stable"],
    [PlatformChannels.UpdatesCheck, "stable"],
    [PlatformChannels.UpdatesDownload, "stable"],
  ]);
});

test("update preload bridge rejects malformed Main check and download payloads", async () => {
  const calls: Array<[string, ...unknown[]]> = [];
  const bridge = createUpdateIpcBridge(async (channel, ...args) => {
    calls.push([channel, ...args]);
    if (channel === PlatformChannels.UpdatesCheck) return { ...checkResult, unexpected: true };
    return { ok: true, path: 42, version: "1.1.0" };
  });

  await assert.rejects(bridge.checkForUpdates(), /invalid update check response/u);
  await assert.rejects(bridge.downloadUpdate(), /invalid update download response/u);
  assert.deepEqual(calls, [
    [PlatformChannels.UpdatesCheck, "stable"],
    [PlatformChannels.UpdatesDownload, "stable"],
  ]);
});

test("update preload bridge passes only a valid selected channel", async () => {
  const calls: Array<[string, ...unknown[]]> = [];
  const bridge = createUpdateIpcBridge(async (channel, ...args) => {
    calls.push([channel, ...args]);
    return checkResult;
  });

  assert.deepEqual(await bridge.checkForUpdates("preview"), checkResult);
  await assert.rejects(bridge.checkForUpdates("canary" as "preview"), /Invalid option/u);
  assert.deepEqual(calls, [[PlatformChannels.UpdatesCheck, "preview"]]);
});

test("update preload bridge validates Show in Finder and Open disk image replies", async () => {
  const replies = new Map<string, unknown>([
    [PlatformChannels.UpdatesReveal, { ok: true }],
    [PlatformChannels.UpdatesOpen, { ok: false, problem: "changed" }],
  ]);
  const bridge = createUpdateIpcBridge(async (channel) => replies.get(channel));
  assert.deepEqual(await bridge.revealDownloadedUpdate(), { ok: true });
  assert.deepEqual(await bridge.openDownloadedUpdate(), { ok: false, problem: "changed" });
  replies.set(PlatformChannels.UpdatesOpen, undefined);
  await assert.rejects(bridge.openDownloadedUpdate(), /invalid update file response/u);
  replies.set(PlatformChannels.UpdatesReveal, { ok: true, path: "/elsewhere" });
  await assert.rejects(bridge.revealDownloadedUpdate(), /invalid update file response/u);
});

test("the production preload exposes the validating bridge, not raw update invokes", async () => {
  const source = await readFile(new URL("../packages/desktop/src/preload/index.ts", import.meta.url), "utf8");
  assert.match(source, /import \{ createUpdateIpcBridge(?:, parseInstallProgress)? \} from "\.\/updateIpcResponseValidation\.js";/u);
  assert.match(source, /\.\.\.createUpdateIpcBridge\(\(channel, \.\.\.args\) => ipcRenderer\.invoke\(channel, \.\.\.args\)\)/u);
  for (const channel of ["UpdatesCheck", "UpdatesDownload", "UpdatesReveal", "UpdatesOpen"]) {
    assert.equal(source.includes(`PlatformChannels.${channel}`), false, `${channel} is invoked only through the bridge`);
  }
});
