// Row 2880, live: the agent tools diagnose and fix the seeded-bug Game Boy game
// tests/fixtures/game-debugger/lantern.asm in the real libmgba harness. The test itself
// re-measures everything after the fix (palette register, sprite colours, ticks per 120
// frames, cycles per main-loop pass); no claim is taken from the tool text alone.
import { mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import assert from "node:assert/strict";
import test from "node:test";
import { createEmulatorTools, type GameToolsContext } from "../src/game-studio/emulatorTools.js";
import type { GameTool } from "../src/game-studio/mcpStdioServer.js";

const repo = resolve(dirname(fileURLToPath(import.meta.url)), "../../..");
const lantern = join(repo, "tests/fixtures/game-debugger/lantern.asm");

test("emulator tools find and fix both seeded lantern defects, re-measured after rebuild", { timeout: 300_000 }, async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-lantern-"));
  const cacheDir = join(root, "cache");
  const source = join(root, "lantern.asm");
  await writeFile(source, await readFile(lantern, "utf8"), "utf8");
  const context: GameToolsContext = { root, cacheDir, env: process.env };
  const { tools, close } = createEmulatorTools(context);
  const byName = new Map<string, GameTool>(tools.map((tool) => [tool.name, tool]));
  const call = async (name: string, args: Record<string, unknown>) => byName.get(name)!.run(args);
  try {
    const built = await call("emulator_build_rom", { source: "lantern.asm" });
    const rom = (built.structured as { rom: string }).rom;
    assert.match(rom, /lantern\.gb$/u);

    await call("emulator_run", { rom, frames: 120, reset: true });

    // Defect 1 (visibility): the palette view shows OBP0 = $00, so sprite colours 1-3 are all white.
    const palettes = await call("emulator_view", { rom, view: "palettes" });
    assert.match(palettes.text, /OBP0 \(\$00\)/u);
    const sprites = await call("emulator_view", { rom, view: "sprites" });
    const drawnBefore = (sprites.structured as { sprites: { index: number; onScreen: boolean; colours: string[] }[] }).sprites;
    const lanternBefore = drawnBefore.find((sprite) => sprite.index === 0)!;
    assert.equal(lanternBefore.onScreen, true);
    assert.deepEqual(lanternBefore.colours, ["#ffffff"]);

    // Memory agrees with the view: OBP0 ($FF48) really holds 0.
    const obp0 = await call("emulator_read_memory", { rom, at: "$FF48", length: 1 });
    assert.equal((obp0.structured as { hex: string }).hex, "00");

    // Defect 2 (speed): one main_loop..wait_vblank pass costs more than a whole frame,
    // and the game ticks far slower than once per frame.
    const cycles = await call("emulator_cycles_per_frame", { rom, frames: 30, from: "main_loop", to: "wait_vblank" });
    const profile = cycles.structured as unknown as { frameCycles: number; frames: { span?: number; entries?: number }[] };
    const entriesBefore = profile.frames.reduce((sum, frame) => sum + (frame.entries ?? 0), 0);
    const spanBefore = profile.frames.reduce((sum, frame) => sum + (frame.span ?? 0), 0);
    assert.ok(entriesBefore > 0, "the main loop span was entered");
    assert.ok(spanBefore / entriesBefore > profile.frameCycles, `one pass (${Math.round(spanBefore / entriesBefore)}) exceeds the frame budget (${profile.frameCycles})`);

    await call("emulator_run", { rom, frames: 120, reset: true });
    const ticksBefore = await call("emulator_read_memory", { rom, at: "wTicks", length: 2 });
    const ticksBeforeHex = (ticksBefore.structured as { hex: string }).hex;
    const ticksBeforeValue = Number.parseInt(ticksBeforeHex.slice(2, 4) + ticksBeforeHex.slice(0, 2), 16);
    assert.ok(ticksBeforeValue < 60, `buggy game ticks ${ticksBeforeValue} times in 120 frames`);

    // A breakpoint stops the CPU at the named symbol.
    await call("emulator_breakpoint", { rom, action: "add", at: "draw_floor" });
    const stopped = await call("emulator_continue", { rom, maxFrames: 30 });
    assert.equal((stopped.structured as { stopped: string }).stopped, "breakpoint");
    assert.match(stopped.text, /draw_floor/u);
    await call("emulator_breakpoint", { rom, action: "clear" });

    // The fixes, as an agent would make them from that evidence:
    // 1. give OBP0 the same identity mapping as BGP; 2. draw the floor once, not every tick.
    const text = await readFile(source, "utf8");
    const fixed = text
      .replace("  xor a                 ; sprite palette\n  ldh [rOBP0], a", "  ld a, %11100100       ; sprite palette: white, light, dark, black\n  ldh [rOBP0], a")
      .replace("  call draw_player\n  ld a, %10010011", "  call draw_player\n  call draw_floor       ; the floor never changes: draw it once\n  ld a, %10010011")
      .replace("  call draw_player\n  call draw_floor       ; keep the floor on screen\n", "  call draw_player\n");
    assert.notEqual(fixed, text);
    await writeFile(source, fixed, "utf8");
    await call("emulator_build_rom", { source: "lantern.asm" });

    // Re-measure everything on the rebuilt ROM (the session restarts by itself).
    await call("emulator_run", { rom, frames: 120, reset: true });
    const obp0After = await call("emulator_read_memory", { rom, at: "$FF48", length: 1 });
    assert.equal((obp0After.structured as { hex: string }).hex, "e4");
    const spritesAfter = await call("emulator_view", { rom, view: "sprites" });
    const lanternAfter = (spritesAfter.structured as { sprites: { index: number; colours: string[] }[] }).sprites.find((sprite) => sprite.index === 0)!;
    assert.ok(lanternAfter.colours.some((colour) => colour !== "#ffffff"), `lantern now shows ${lanternAfter.colours.join(",")}`);

    await call("emulator_run", { rom, frames: 120, reset: true });
    const ticksAfter = await call("emulator_read_memory", { rom, at: "wTicks", length: 2 });
    const ticksAfterHex = (ticksAfter.structured as { hex: string }).hex;
    const ticksAfterValue = Number.parseInt(ticksAfterHex.slice(2, 4) + ticksAfterHex.slice(0, 2), 16);
    assert.ok(ticksAfterValue >= 110, `fixed game ticks ${ticksAfterValue} times in 120 frames`);

    const cyclesAfter = await call("emulator_cycles_per_frame", { rom, frames: 30, from: "main_loop", to: "wait_vblank" });
    const profileAfter = cyclesAfter.structured as unknown as { frameCycles: number; frames: { span?: number; entries?: number }[] };
    const entriesAfter = profileAfter.frames.reduce((sum, frame) => sum + (frame.entries ?? 0), 0);
    const spanAfter = profileAfter.frames.reduce((sum, frame) => sum + (frame.span ?? 0), 0);
    assert.ok(entriesAfter >= 25, `main loop entered ${entriesAfter} times in 30 frames`);
    assert.ok(spanAfter / entriesAfter < profileAfter.frameCycles / 10, `one pass is now ${Math.round(spanAfter / entriesAfter)} cycles`);

    // The Host capture used by the design-canvas panel decodes the same fixed game.
    const { runDebuggerCapture } = await import("../src/game-studio/debuggerHost.js");
    const view = await runDebuggerCapture({ root, source: "lantern.asm", frames: 120, cacheDir, env: process.env });
    assert.equal(view.platform, "gb");
    assert.equal(view.displayOn, true);
    assert.ok(view.images.screenPngBase64.length > 100);
    assert.ok(view.images.backgroundPngBase64 && view.images.backgroundPngBase64.length > 100);
    assert.ok(view.cyclesPerFrame.meanLoadPercent < 50, `CPU load ${view.cyclesPerFrame.meanLoadPercent}% after the fix`);
    assert.ok(view.sprites.some((sprite) => sprite.index === 0 && sprite.colours.some((colour) => colour !== "#ffffff")));
  } finally {
    await close();
  }
});
