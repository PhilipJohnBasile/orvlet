// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Run with: pnpm exec tsx --test tests/kept-provider-host-settings.parity4d.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { PlatformChannels } from "../packages/shared/src/channels.ts";
import {
  installKeptEngineSupport,
  settingFrom,
  type KeepRunningSettings,
} from "../packages/desktop/src/main/providerHost/providerHostMain.ts";

test("settingFrom and installKeptEngineSupport track externalAgentsKeepRunning cleanly alongside orvletEngineKeepRunning", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-kept-host-parity4d-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const settingsDir = join(dir, ".orvlet", "v2");
  await mkdir(settingsDir, { recursive: true });
  const settingsFile = join(settingsDir, "setting.json");

  const initial = settingFrom(
    {
      orvletEngineKeepRunning: true,
      orvletEngineKeepRunningIdleMinutes: 120,
      externalAgentsKeepRunning: true,
    },
    { enabled: false, idleMinutes: 30, externalAgentsKeepRunning: false },
  );
  assert.deepEqual(initial, {
    enabled: true,
    idleMinutes: 120,
    externalAgentsKeepRunning: true,
  });

  // Partial patch preserves untouched setting fields
  const afterPartial = settingFrom({ externalAgentsKeepRunning: false }, initial);
  assert.deepEqual(afterPartial, {
    enabled: true,
    idleMinutes: 120,
    externalAgentsKeepRunning: false,
  });

  let storedSettings: KeepRunningSettings = {
    orvletEngineKeepRunning: true,
    orvletEngineKeepRunningIdleMinutes: 30,
    externalAgentsKeepRunning: false,
  };
  const registeredChannels: string[] = [];
  const startedKeepers: Array<{ agentId: string; idleMinutes: number }> = [];

  const support = installKeptEngineSupport({
    settingsFile,
    readSettings: async () => storedSettings,
    logger: { info: () => undefined, warn: () => undefined },
    stopCurrentEngine: async () => undefined,
    ipc: {
      handle: (channel) => {
        registeredChannels.push(channel);
      },
    },
    startAgentKeeper: async (input) => {
      startedKeepers.push({ agentId: input.agentId, idleMinutes: input.idleMinutes });
      return { token: "test-token", socketPath: join(dir, "keeper.sock") };
    },
  });

  assert.deepEqual(registeredChannels, [PlatformChannels.EndAllProviderHosts]);

  // Refuses starting external agent keeper while externalAgentsKeepRunning is false
  await assert.rejects(
    () =>
      support.startExternalAgentKeeper({
        keeperCommand: { file: process.execPath, args: [] },
        keeperEnv: process.env,
        folder: join(dir, "keeper"),
        command: "claude",
        args: [],
        cwd: dir,
        env: {},
        agentId: "claude",
        fingerprint: "a".repeat(64),
      }),
    /Keeping external agents running after quit is disabled/u,
  );
  assert.equal(support.keepRunningOnQuit(), true);
  assert.equal(support.keepExternalAgentsRunningOnQuit(), false);

  // Enable externalAgentsKeepRunning via applySettingsPatch and readSettings
  storedSettings = { ...storedSettings, externalAgentsKeepRunning: true, orvletEngineKeepRunningIdleMinutes: 120 };
  support.applySettingsPatch({ externalAgentsKeepRunning: true, orvletEngineKeepRunningIdleMinutes: 120 });
  assert.equal(support.keepRunningOnQuit(), true);
  assert.equal(support.keepExternalAgentsRunningOnQuit(), true);

  const started = await support.startExternalAgentKeeper({
    keeperCommand: { file: process.execPath, args: [] },
    keeperEnv: process.env,
    folder: join(dir, "keeper"),
    command: "claude",
    args: [],
    cwd: dir,
    env: {},
    agentId: "claude",
    fingerprint: "a".repeat(64),
  });
  assert.equal(started.token, "test-token");
  assert.deepEqual(startedKeepers, [{ agentId: "claude", idleMinutes: 120 }]);
});
