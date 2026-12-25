// Run with: pnpm exec tsx --test packages/services/test/hybridAneGpuSettingsMerge.test.ts
import assert from "node:assert/strict";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { createSettingService } from "../src/setting/settingService.js";

test("settingService merges partial orvletEngineHybridAcceleration patches without clobbering sibling flags", async (t) => {
  const home = await mkdtemp(join(tmpdir(), "orvlet-hybrid-settings-"));
  const previous = process.env.ORVLET_DESKTOP_HOME_DIR;
  process.env.ORVLET_DESKTOP_HOME_DIR = home;
  t.after(async () => {
    if (previous === undefined) delete process.env.ORVLET_DESKTOP_HOME_DIR;
    else process.env.ORVLET_DESKTOP_HOME_DIR = previous;
    await rm(home, { recursive: true, force: true });
  });
  await mkdir(join(home, ".orvlet", "v2"), { recursive: true });

  const service = createSettingService();
  const initial = await service.get();
  assert.deepEqual(initial.orvletEngineHybridAcceleration, {
    mode: "auto",
    fp8ValueIsland: true,
    qkScratchpadCoalescing: true,
    splitDecodeGpuKeepAlive: true,
  });

  await service.update({ orvletEngineHybridAcceleration: { fp8ValueIsland: false } });
  await service.update({ orvletEngineHybridAcceleration: { mode: "off" } });

  const after = await service.get();
  assert.deepEqual(after.orvletEngineHybridAcceleration, {
    mode: "off",
    fp8ValueIsland: false,
    qkScratchpadCoalescing: true,
    splitDecodeGpuKeepAlive: true,
  });
});
