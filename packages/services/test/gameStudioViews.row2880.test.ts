// Row 2880: the pure pieces of the emulator debugger — Game Boy and GBA video-memory decoders,
// symbol tables, MCP stdio protocol and workspace path confinement. No emulator runs here; the
// live harness and the seeded-bug proof game are covered by gameStudioDebugger.row2880.test.ts.
import { mkdtemp, realpath, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import assert from "node:assert/strict";
import test from "node:test";
import {
  gbBackground,
  gbPalettes,
  gbSprites,
  gbTileSheet,
  gbVideoState,
  gbaPalettes,
  gbaSprites,
  gbaVideoState,
  type GbVideoMemory,
  type GbaVideoMemory,
} from "../src/game-studio/consoleViews.js";
import { nearestSymbol, parseSymbols, resolveAddress } from "../src/game-studio/consoleDebugger.js";
import { resolveInside, createEmulatorTools } from "../src/game-studio/emulatorTools.js";
import { serveMcp } from "../src/game-studio/mcpStdioServer.js";

/** A GB video memory with tile 1 solid colour-index 3, sprite 0 using it, LCD on. */
function gbMemory(obp0: number): GbVideoMemory {
  const vram = new Uint8Array(0x2000);
  for (let i = 0; i < 16; i += 1) vram[16 + i] = 0xff; // tile 1: every pixel index 3
  vram[0x1800] = 1; // background map cell 0 uses tile 1
  const oam = new Uint8Array(0xa0);
  oam.set([16 + 40, 8 + 40, 1, 0], 0); // sprite 0 at (40,40), tile 1, OBP0
  const io = new Uint8Array(12);
  io[0] = 0x93; // LCDC: display on, $8000 tiles, $9800 map, sprites on, background on
  io[7] = 0xe4; // BGP identity
  io[8] = obp0;
  io[9] = 0xe4;
  return { vram, oam, io };
}

test("GB views decode palettes, tiles, background and sprites from raw bus bytes", () => {
  const memory = gbMemory(0xe4);
  const state = gbVideoState(memory);
  assert.equal(state.displayOn, true);
  assert.equal(state.spritesOn, true);
  assert.equal(state.registers.OBP0, 0xe4);

  const palettes = gbPalettes(memory);
  assert.deepEqual(palettes.map((palette) => palette.name), ["BGP", "OBP0", "OBP1"]);
  assert.deepEqual(palettes[1]!.colours.map((colour) => colour.shade), [0, 1, 2, 3]);

  const tiles = gbTileSheet(memory);
  assert.deepEqual(tiles.nonBlank, [1]);
  const background = gbBackground(memory);
  assert.equal(background.mapBase, 0x9800);
  assert.deepEqual(background.tilesUsed, [0, 1]);

  const { sprites } = gbSprites(memory);
  assert.equal(sprites.length, 40);
  const lantern = sprites[0]!;
  assert.equal(lantern.onScreen, true);
  assert.equal(lantern.opaquePixels, 64);
  assert.deepEqual(lantern.colours, ["#000000"]); // index 3 through the identity palette is black
});

test("GB sprite view exposes the seeded OBP0=0 defect as flat white", () => {
  const { sprites } = gbSprites(gbMemory(0x00));
  // The sprite still has opaque pixels, but every one shows white: invisible on a white sky.
  assert.equal(sprites[0]!.opaquePixels, 64);
  assert.deepEqual(sprites[0]!.colours, ["#ffffff"]);
});

test("GBA views decode palettes and sprites from raw bus bytes", () => {
  const palette = new Uint8Array(0x400);
  const vram = new Uint8Array(0x18000);
  const oam = new Uint8Array(0x400);
  const io = new Uint8Array(16);
  // OBJ palette colour 1 = pure red (15-bit BGR: red is the low field).
  palette[512 + 2] = 31;
  // Sprite tile 0 (at $06010000): first row all colour index 1 (4bpp pairs 0x11).
  vram.fill(0x11, 0x10000, 0x10000 + 4);
  // OAM entry 0: 8x8 at (10, 20), tile 0, palette bank 0.
  oam[0] = 20;
  oam[2] = 10;
  io[0] = 0x40; io[1] = 0x10; // DISPCNT: 1-D mapping + sprites on, forced blank off
  const memory: GbaVideoMemory = { palette, vram, oam, io };
  const state = gbaVideoState(memory);
  assert.equal(state.spritesOn, true);
  assert.equal(state.displayOn, true);
  const palettes = gbaPalettes(memory);
  assert.equal(palettes.length, 32);
  assert.deepEqual(palettes[16]!.colours[1]!.rgb, [255, 0, 0]);
  const { sprites } = gbaSprites(memory);
  assert.equal(sprites.length, 128);
  assert.equal(sprites[0]!.onScreen, true);
  assert.equal(sprites[0]!.opaquePixels, 8);
  assert.deepEqual(sprites[0]!.colours, ["#ff0000"]);
});

test("symbol tables parse RGBDS and nm listings and resolve names and addresses", () => {
  const rgbds = parseSymbols("00:0150 start\n00:01a2 main_loop\n00:c000 wTicks\n", "rgbds");
  assert.equal(resolveAddress("main_loop", rgbds), 0x1a2);
  assert.equal(resolveAddress("$c000", rgbds), 0xc000);
  assert.equal(resolveAddress("0x150", rgbds), 0x150);
  assert.equal(nearestSymbol(0x1a5, rgbds), "main_loop+3");
  assert.throws(() => resolveAddress("nope", rgbds), /No symbol named "nope"/u);
  const nm = parseSymbols("080000d0 T main\n02000000 B frame_counter\n", "nm");
  assert.equal(resolveAddress("main", nm), 0x080000d0);
});

test("agent paths are confined to the served workspace, symlinks included", async () => {
  const root = await mkdtemp(join(tmpdir(), "orvlet-game-tools-"));
  await writeFile(join(root, "game.asm"), "; test\n", "utf8");
  const context = { root, cacheDir: root, env: process.env };
  assert.equal(await resolveInside(context, "game.asm"), await realpath(join(root, "game.asm")));
  await assert.rejects(() => resolveInside(context, "../outside.txt"), /No such file|outside the project folder/u);
  await assert.rejects(() => resolveInside(context, "/etc/passwd"), /outside the project folder/u);
});

test("the MCP server answers initialize, ping and tools/list and reports tool errors without dying", async () => {
  const input = new PassThrough();
  const output = new PassThrough();
  const lines: Record<string, unknown>[] = [];
  let buffered = "";
  output.setEncoding("utf8");
  output.on("data", (chunk: string) => {
    buffered += chunk;
    for (;;) {
      const end = buffered.indexOf("\n");
      if (end < 0) break;
      lines.push(JSON.parse(buffered.slice(0, end)) as Record<string, unknown>);
      buffered = buffered.slice(end + 1);
    }
  });
  const root = await mkdtemp(join(tmpdir(), "orvlet-game-tools-"));
  const emulator = createEmulatorTools({ root, cacheDir: root, env: process.env });
  const served = serveMcp({ name: "orvlet-game-tools", version: "1.0.0", tools: emulator.tools, input, output, onClose: () => emulator.close() });
  const send = (message: unknown) => input.write(`${JSON.stringify(message)}\n`);
  send({ jsonrpc: "2.0", id: 1, method: "initialize", params: { protocolVersion: "2025-06-18" } });
  send({ jsonrpc: "2.0", id: 2, method: "ping" });
  send({ jsonrpc: "2.0", id: 3, method: "tools/list" });
  send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "emulator_build_rom", arguments: { source: "missing.asm" } } });
  send({ jsonrpc: "2.0", id: 5, method: "nope" });
  input.end();
  await served;
  const byId = new Map(lines.map((line) => [line.id, line]));
  assert.equal((byId.get(1)!.result as { protocolVersion: string }).protocolVersion, "2025-06-18");
  assert.deepEqual(byId.get(2)!.result, {});
  const tools = (byId.get(3)!.result as { tools: { name: string }[] }).tools.map((tool) => tool.name);
  assert.deepEqual(tools, [
    "emulator_build_rom", "emulator_run", "emulator_breakpoint", "emulator_watch", "emulator_continue",
    "emulator_step", "emulator_read_memory", "emulator_write_memory", "emulator_view",
    "emulator_cycles_per_frame", "emulator_symbols",
  ]);
  const failure = byId.get(4)!.result as { isError: boolean; content: { text: string }[] };
  assert.equal(failure.isError, true);
  assert.match(failure.content[0]!.text, /No such file/u);
  assert.equal((byId.get(5)!.error as { code: number }).code, -32601);
});
