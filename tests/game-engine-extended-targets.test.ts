// Run with: pnpm exec tsx --test tests/game-engine-extended-targets.test.ts
// Real CPU-only compilation, header verification, Yosys synthesis, and Verilator simulation
// across all 10 reopened open-source Game Engine Mode target groups
// (rows 2852, 2853, 2856, 2858, 2859, 2864, 2865, 2867, 2871, 2872).
import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import {
  EXTENDED_GAME_TARGET_CATALOG,
  assertOpenBiosPolicy,
  assembleTic80LuaCartridge,
  validateTic80LuaCartridge,
} from "../packages/shared/src/game-engine-extended-targets.ts";
import {
  build6502Target,
  buildAndVerifyFpgaConsole,
  buildArmNintendoKernel,
  buildOwnerBiosBlockedTarget,
  buildSegaM68kRom,
  buildStandaloneRetroArtifact,
  buildZ80Cartridge,
  detectExtendedGameTargets,
} from "../packages/services/src/game-engine/gameEngineExtendedTargets.ts";

test("extended game targets: catalog covers all 10 reopened rows and enforces open-BIOS policy", async () => {
  const rowIds = EXTENDED_GAME_TARGET_CATALOG.map((entry) => entry.rowId);
  assert.deepEqual(rowIds, [2852, 2853, 2856, 2858, 2859, 2864, 2865, 2867, 2871, 2872]);

  for (const blocked of [
    "https://example.com/scph5500.bin",
    "/tmp/bios/scph5500.bin",
    "/tmp/bios/gba_bios.bin",
    "/tmp/bios/disksys.rom",
    "/tmp/bios/ti84ce.rom",
    "/tmp/bios/dc_boot.bin",
  ]) {
    assert.equal(assertOpenBiosPolicy(blocked).allowed, false, blocked);
  }
  for (const allowed of [
    "/opt/open/FreeBIOS.bin",
    "/opt/open/cbios_main_msx1.rom",
    "/opt/open/emutos.img",
    "/opt/open/altirraos_xl.rom",
    "/tmp/build/game.sms",
  ]) {
    assert.equal(assertOpenBiosPolicy(allowed).allowed, true, allowed);
  }

  const detected = await detectExtendedGameTargets();
  assert.equal(detected.length, 10);
  const byRow = new Map(detected.map((entry) => [entry.rowId, entry]));
  for (const rowId of [2852, 2853, 2856, 2858, 2859, 2864, 2865, 2867, 2871, 2872] as const) {
    assert.equal(byRow.get(rowId)?.readyToBuild, true, `row ${rowId} toolchain ready on this Mac`);
  }
});

test("row #2872 FPGA hardware: real Yosys iCE40 synthesis + real Verilator 3-frame simulation", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-fpga-2872-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const report = await buildAndVerifyFpgaConsole(dir);
  assert.equal(report.topModule, "orvlet_mini_console");
  assert.equal(report.width, 160);
  assert.equal(report.height, 120);
  assert.equal(report.frames, 3);
  assert.equal(report.fps, 60);
  assert.equal(report.variedPixels, true);
  assert.equal(report.framesDiffer, true);
  assert.ok(report.audioEdges > 100, `expected audio square-wave toggles, got ${report.audioEdges}`);
  assert.ok(report.yosysCells > 20, `expected synthesized cells > 20, got ${report.yosysCells}`);
  assert.ok(report.yosysLut4 > 10, `expected SB_LUT4 > 10, got ${report.yosysLut4}`);
});

test("rows #2852, #2853, #2856, #2858, #2859, #2864, #2865, #2867, #2871: real CPU compilation and header checks", async (t) => {
  const dir = await mkdtemp(join(tmpdir(), "orvlet-retro-targets-"));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // #2852 Nintendo 3D era (DS ARM9 + 3DS ARM11 kernels)
  const nds = await buildArmNintendoKernel("nds-arm9", join(dir, "nds"));
  const n3ds = await buildArmNintendoKernel("n3ds-arm11", join(dir, "n3ds"));
  assert.equal(nds.rowId, 2852);
  assert.ok(nds.headerVerified && nds.bytes > 0);
  assert.equal(n3ds.rowId, 2852);
  assert.ok(n3ds.headerVerified && n3ds.bytes > 0);

  // #2853 Sega (Genesis + Master System) & #2865 Sega Pico
  const genesis = await buildSegaM68kRom("genesis", join(dir, "genesis"));
  const pico = await buildSegaM68kRom("pico", join(dir, "pico"));
  const sms = await buildZ80Cartridge("sms", join(dir, "sms"));
  assert.equal(genesis.rowId, 2853);
  assert.ok(genesis.headerVerified && genesis.bytes >= 0x200);
  assert.equal(pico.rowId, 2865);
  assert.ok(pico.headerVerified && pico.bytes >= 0x200);
  assert.equal(sms.rowId, 2853);
  assert.ok(sms.headerVerified && sms.bytes === 0x8000);

  // #2856 NEC/SNK/Bandai/others (ColecoVision Z80)
  const coleco = await buildZ80Cartridge("coleco", join(dir, "coleco"));
  assert.equal(coleco.rowId, 2856);
  assert.ok(coleco.headerVerified && coleco.bytes >= 0x4000);

  // #2858 Retro computers (C64 .prg, Apple II, MSX, DOS .com)
  const c64 = await build6502Target("c64", join(dir, "c64"));
  const apple2 = await build6502Target("apple2", join(dir, "apple2"));
  const msx = await buildZ80Cartridge("msx", join(dir, "msx"));
  const dos = await buildStandaloneRetroArtifact("dos-com", join(dir, "dos"));
  for (const item of [c64, apple2, msx, dos]) {
    assert.equal(item.rowId, 2858);
    assert.ok(item.headerVerified && item.bytes > 0, item.variant);
  }

  // #2859 Fantasy & indie handhelds (TIC-80 Lua cartridge)
  const tic80 = await buildStandaloneRetroArtifact("tic80-lua", join(dir, "tic80"));
  assert.equal(tic80.rowId, 2859);
  assert.equal(tic80.headerVerified, true);
  assert.equal(validateTic80LuaCartridge(assembleTic80LuaCartridge("Demo")).ok, true);

  // #2864 Nintendo oddities (FDS ca65) & #2867 More handhelds (Watara Supervision 65C02)
  const fds = await build6502Target("fds-ca65", join(dir, "fds"));
  const svision = await build6502Target("supervision-65c02", join(dir, "svision"));
  assert.equal(fds.rowId, 2864);
  assert.ok(fds.headerVerified && fds.bytes > 0);
  assert.equal(svision.rowId, 2867);
  assert.ok(svision.headerVerified && svision.bytes > 0);

  // #2871 Graphing calculators (TI-84 Plus CE .8xp container)
  const ti84 = await buildStandaloneRetroArtifact("ti84ce-8xp", join(dir, "ti84ce"));
  assert.equal(ti84.rowId, 2871);
  assert.equal(ti84.headerVerified, true);
});

test("owner-BIOS-blocked targets (#2854, #2855, #2866, #2868, #2869, #2870): real CPU builds and strict BIOS refusal", async (t) => {
  for (const blockedBios of [
    "/tmp/bios/scph-70012.bin",
    "/tmp/bios/co19156.u8",
    "/tmp/bios/7800.u7",
    "/tmp/bios/lynx.bin",
    "/tmp/bios/jagboot.rom",
    "/tmp/bios/Complex_4627.bin",
    "/tmp/bios/o2bios.rom",
    "/tmp/bios/pcfx.rom",
    "/tmp/bios/iplrom.dat",
    "/tmp/bios/fmtowns.zip",
  ]) {
    assert.equal(assertOpenBiosPolicy(blockedBios).allowed, false, blockedBios);
  }
  const dir = await mkdtemp(join(tmpdir(), "orvlet-bios-blocked-builds-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cases = [
    ["a2600", 2855],
    ["a5200", 2855],
    ["lynx", 2855],
    ["aquarius-z80", 2868],
    ["x68000", 2869],
    ["atari8bit-xex", 2870],
    ["atarist-prg", 2870],
    ["bbc-6502", 2870],
  ] as const;
  for (const [variant, expectedRow] of cases) {
    const built = await buildOwnerBiosBlockedTarget(variant, join(dir, variant));
    assert.equal(built.rowId, expectedRow, variant);
    assert.ok(built.headerVerified && built.bytes > 0, `${variant}: ${built.detail}`);
  }
});
