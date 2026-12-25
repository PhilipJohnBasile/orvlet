// Run with: pnpm exec tsx --test packages/services/test/gameEngineSoundChips.row2875.test.ts
// Row 2875: creating a game for a hardware profile writes the driver for that profile's real sound chip
// (src/apu.ts), and the generated driver renders audible PCM from the chip's own register writes.
import assert from "node:assert/strict";
import { mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { createGameEngine } from "../src/game-engine/gameEngineHost.js";

const CASES = [
  { profile: "gameboy-dmg", chip: "gameboy-dmg" },
  { profile: "nes", chip: "nes-2a03" },
  { profile: "snes", chip: "spc700" },
  { profile: "genesis", chip: "ym2612" },
  { profile: "c64", chip: "sid-6581" },
] as const;

for (const entry of CASES) {
  test(`a ${entry.profile} game is generated with the ${entry.chip} driver and it plays`, async () => {
    const ws = await mkdtemp(join(tmpdir(), "orvlet-game-chip-"));
    const engine = createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
    try {
      const created = await engine.handle({ taskId: "task-1", workspacePath: ws, request: { kind: "create", name: "Star Runner", target: "console-style", hardwareProfile: entry.profile } });
      assert.equal(created.kind, "project");
      if (created.kind !== "project") throw new Error("unreachable");
      assert.equal(created.project.hardwareProfile, entry.profile);
      const root = await realpath(join(ws, created.project.folder));
      const source = await readFile(join(root, "src/apu.ts"), "utf8");
      assert.match(source, new RegExp(`id: "${entry.chip}"`));
      const apu = (await import(`${pathToFileURL(join(root, "src/apu.ts")).href}?c=${entry.profile}-${Date.now()}`)) as {
        CHIP: { id: string };
        createMusicBox(): { renderSeconds(s: number): { samples: number; rms: number }; status(): Record<string, unknown> };
      };
      assert.equal(apu.CHIP.id, entry.chip);
      const music = apu.createMusicBox();
      const rendered = music.renderSeconds(0.5);
      assert.equal(rendered.samples, 24_000);
      assert.ok(rendered.rms > 0.002, `audible (rms ${rendered.rms})`);
      assert.ok(Number(music.status().registerWrites) > 0);
    } finally {
      await engine.stopAll();
      await rm(ws, { recursive: true, force: true });
    }
  });
}

test("switching the profile of an existing project swaps the generated driver but never an edited one", async () => {
  const ws = await mkdtemp(join(tmpdir(), "orvlet-game-chip-switch-"));
  const engine = createGameEngine(async () => true, { rootDir: () => join(ws, ".data"), env: () => process.env });
  try {
    const created = await engine.handle({ taskId: "task-1", workspacePath: ws, request: { kind: "create", name: "Star Runner", target: "console-style" } });
    if (created.kind !== "project") throw new Error("unreachable");
    const root = await realpath(join(ws, created.project.folder));
    assert.match(await readFile(join(root, "src/apu.ts"), "utf8"), /id: "gameboy-dmg"/);
    const scope = { taskId: "task-1", workspacePath: ws };
    await engine.handle({ ...scope, request: { kind: "selectTarget", projectId: created.project.id, target: "console-style", hardwareProfile: "nes" } });
    assert.match(await readFile(join(root, "src/apu.ts"), "utf8"), /id: "nes-2a03"/);
    // The user edits the driver: switching again keeps their file.
    const edited = `${await readFile(join(root, "src/apu.ts"), "utf8")}\n// my own tweak\n`;
    await writeFile(join(root, "src/apu.ts"), edited);
    await engine.handle({ ...scope, request: { kind: "selectTarget", projectId: created.project.id, target: "console-style", hardwareProfile: "genesis" } });
    assert.equal(await readFile(join(root, "src/apu.ts"), "utf8"), edited);
  } finally {
    await engine.stopAll();
    await rm(ws, { recursive: true, force: true });
  }
});
