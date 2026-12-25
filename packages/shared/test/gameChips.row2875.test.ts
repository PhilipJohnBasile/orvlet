// Run with: pnpm exec tsx --test packages/shared/test/gameChips.row2875.test.ts
// Row 2875: each sound chip's generated src/apu.ts renders PCM from that chip's own register writes, at the
// pitch the written registers encode (measured by autocorrelation), through the same MusicBox interface.
import assert from "node:assert/strict";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import test from "node:test";
import { GAME_SOUND_CHIP_IDS, gameChipTemplate, type GameSoundChipId } from "../src/game-engine-template-chips.ts";

interface ChipModule {
  CHIP: { id: string; channels: string[]; driver: string };
  createMusicBox(): {
    sfx(name: "jump" | "collect" | "clear" | "hurt"): void;
    renderPcm(seconds: number): Float32Array;
    renderSeconds(seconds: number): { samples: number; rms: number };
    status(): Record<string, unknown>;
  };
}

async function load(chip: GameSoundChipId, dir: string): Promise<ChipModule> {
  const file = join(dir, `${chip}.ts`);
  await writeFile(file, gameChipTemplate(chip));
  return (await import(`${pathToFileURL(file).href}?t=${Date.now()}`)) as ChipModule;
}

/** Strongest period between 150 Hz and 3 kHz by normalised autocorrelation of the settled signal. */
function dominantHz(pcm: Float32Array, sampleRate = 48000): number {
  const start = Math.floor(pcm.length / 4);
  const window = pcm.subarray(start, start + 8192);
  let best = 0;
  let bestLag = 0;
  for (let lag = Math.floor(sampleRate / 3000); lag <= Math.floor(sampleRate / 150); lag += 1) {
    let sum = 0;
    for (let i = 0; i + lag < window.length; i += 1) sum += window[i]! * window[i + lag]!;
    if (sum > best * 1.02) { best = sum; bestLag = lag; }
  }
  // Prefer the shortest lag that is nearly as strong (avoids octave-down picks on periodic waves).
  return sampleRate / bestLag;
}

const EXPECTED: Record<GameSoundChipId, { id: string; channels: number }> = {
  "nes-2a03": { id: "nes-2a03", channels: 4 },
  sn76489: { id: "sn76489", channels: 4 },
  "sid-6581": { id: "sid-6581", channels: 3 },
  ym2612: { id: "ym2612", channels: 6 },
  spc700: { id: "spc700", channels: 8 },
};

for (const chip of GAME_SOUND_CHIP_IDS) {
  test(`${chip}: registers become audible PCM at the written pitch`, async () => {
    const dir = await mkdtemp(join(tmpdir(), "chips2875-"));
    try {
      const mod = await load(chip, dir);
      assert.equal(mod.CHIP.id, EXPECTED[chip].id);
      assert.equal(mod.CHIP.channels.length, EXPECTED[chip].channels);
      const box = mod.createMusicBox();
      const idle = box.renderPcm(0.2);
      assert.ok(idle.subarray(idle.length / 2).every((v) => Math.abs(v) < 0.002), "silent before any note is written (the output stage settles to zero)");
      box.sfx("jump");
      const pcm = box.renderPcm(0.4);
      let sum = 0;
      for (const v of pcm) sum += v * v;
      const rms = Math.sqrt(sum / pcm.length);
      assert.ok(rms > 0.005, `${chip} is audible (rms ${rms})`);
      assert.ok(pcm.every((v) => Number.isFinite(v) && Math.abs(v) <= 1.5), "bounded finite samples");
      const hz = dominantHz(pcm);
      const target = 1046.5;
      assert.ok(Math.abs(hz - target) / target < 0.04, `${chip} jump pitch ${hz.toFixed(1)} Hz is within 4% of ${target}`);
      const music = mod.createMusicBox().renderSeconds(1);
      assert.equal(music.samples, 48000);
      assert.ok(music.rms > 0.003, `${chip} tune is audible (rms ${music.rms})`);
      assert.ok(Number(box.status().registerWrites) > 0);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
}

test("the chips render deterministically (same writes, same PCM)", async () => {
  const dir = await mkdtemp(join(tmpdir(), "chips2875-"));
  try {
    for (const chip of GAME_SOUND_CHIP_IDS) {
      const mod = await load(chip, dir);
      const a = mod.createMusicBox();
      a.sfx("collect");
      const first = a.renderPcm(0.1);
      const b = mod.createMusicBox();
      b.sfx("collect");
      const second = b.renderPcm(0.1);
      assert.deepEqual(Array.from(first.subarray(0, 2000)), Array.from(second.subarray(0, 2000)), chip);
    }
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
