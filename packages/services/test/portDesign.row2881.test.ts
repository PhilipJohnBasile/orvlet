// Row 2881: one design realised on four targets, each with its own engine, every version built
// and played: GB/GBA collect and win, Mac controls alter the game, and the web simulation wins.
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import assert from "node:assert/strict";
import test from "node:test";
import { portGameDesign } from "../src/game-studio/portDesign.js";

test("one design ports to macOS, Game Boy, GBA and web engines that each play the game", { timeout: 1_200_000 }, async () => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-ports-"));
  const matrix = await portGameDesign(
    join(dir, "ember"),
    { title: "Ember Run", summary: "Run right, collect every ember and reach the beacon." },
    { cacheDir: join(dir, "cache"), env: process.env },
  );
  assert.deepEqual(matrix.targets.map((target) => target.target), ["macos-native", "game-boy", "game-boy-advance", "web"]);
  const engines = new Set(matrix.targets.map((target) => target.engine));
  assert.equal(engines.size, 4, "four different engines, not one engine wrapped four ways");
  for (const target of matrix.targets) {
    assert.ok(target.keeps.length >= 3 && target.adapts.length >= 1, `${target.target} records keeps and adapts`);
  }
  const gb = matrix.targets[1]!.receipt as { collected: number; won: number; playerX: number };
  assert.equal(gb.collected, 3, "the Game Boy version collected all three embers");
  assert.equal(gb.won, 1, "the Game Boy version reached the beacon");
  const gba = matrix.targets[2]!.receipt as { collected: number; won: number };
  assert.equal(gba.collected, 3, "the GBA version collected all three embers");
  assert.equal(gba.won, 1, "the GBA version reached the beacon");
  const web = matrix.targets[3]!.receipt as { collected: number; won: boolean };
  assert.equal(web.collected, 3);
  assert.equal(web.won, true);
  const mac = matrix.targets[0]!.receipt as { frames: number; game: Record<string, unknown>; initialGame: Record<string, unknown> };
  assert.ok(mac.frames >= 100);
  assert.ok(["playerX", "collected", "lives", "state"].some(key => mac.game[key] !== mac.initialGame[key]));
  const md = await readFile(join(dir, "ember/matrix.md"), "utf8");
  assert.match(md, /game-boy/u);
  assert.match(md, /Keeps/u);
  const saved = JSON.parse(await readFile(join(dir, "ember/matrix.json"), "utf8")) as typeof matrix;
  assert.equal(saved.targets.length, 4);
});
