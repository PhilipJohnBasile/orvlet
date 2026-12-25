// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Extended open-source Game Engine Mode target catalog, open-BIOS fail-closed policy guard,
// and binary/cartridge header verifiers (specs/game-engine-mode.md, rows 2852, 2853, 2856,
// 2858, 2859, 2864, 2865, 2867, 2871, 2872). Pure functions only — zero Node I/O.
import { z } from "zod";

export type ExtendedGameTargetRowId =
  | 2852
  | 2853
  | 2856
  | 2858
  | 2859
  | 2864
  | 2865
  | 2867
  | 2871
  | 2872;

export type OpenBiosPolicy = "none" | "open-hle" | "owner-dump-only";

export interface ExtendedGameTargetDescriptor {
  readonly rowId: ExtendedGameTargetRowId;
  readonly targetId: string;
  readonly label: string;
  readonly systems: readonly string[];
  readonly buildTools: readonly string[];
  readonly emulators: readonly string[];
  readonly targetFps: number;
  readonly biosPolicy: OpenBiosPolicy;
  readonly repoSampleDirs: readonly string[];
}

export const EXTENDED_GAME_TARGET_CATALOG: readonly ExtendedGameTargetDescriptor[] = [
  {
    rowId: 2852,
    targetId: "nintendo-3d-era",
    label: "Nintendo 3D era (N64, GameCube/Wii, DS, 3DS)",
    systems: ["Nintendo 64", "GameCube/Wii", "Nintendo DS", "Nintendo 3DS"],
    buildTools: ["arm-none-eabi-gcc", "arm-none-eabi-objcopy"],
    emulators: ["ares"],
    targetFps: 60,
    biosPolicy: "open-hle",
    repoSampleDirs: ["tools/game-console/targets/n64", "tools/game-console/targets/gc", "tools/game-console/targets/nds", "tools/game-console/targets/n3ds"],
  },
  {
    rowId: 2853,
    targetId: "sega-consoles",
    label: "Sega (SG-1000, Master System, Game Gear, Genesis/Mega Drive, Saturn, Dreamcast)",
    systems: ["SG-1000", "Master System", "Game Gear", "Genesis/Mega Drive", "32X", "Saturn", "Dreamcast"],
    buildTools: ["m68k-elf-gcc", "m68k-elf-objcopy", "sdcc", "wla-z80"],
    emulators: ["mame", "mednafen"],
    targetFps: 59.92,
    biosPolicy: "open-hle",
    repoSampleDirs: ["tools/game-console/targets/sg1000", "tools/game-console/targets/sms", "tools/game-console/targets/genesis"],
  },
  {
    rowId: 2856,
    targetId: "nec-snk-bandai-others",
    label: "NEC, SNK, Bandai and others (PC Engine, Neo Geo, WonderSwan, Vectrex, ColecoVision)",
    systems: ["PC Engine/TurboGrafx-16", "Neo Geo AES/MVS", "WonderSwan", "Vectrex", "ColecoVision", "Intellivision", "3DO"],
    buildTools: ["sdcc", "ca65"],
    emulators: ["mednafen", "mame"],
    targetFps: 59.83,
    biosPolicy: "open-hle",
    repoSampleDirs: ["tools/game-console/targets/pce", "tools/game-console/targets/wswan"],
  },
  {
    rowId: 2858,
    targetId: "retro-computers",
    label: "Retro computers (C64, VIC-20, MSX, Apple II, Amiga, DOS, ZX Spectrum, Amstrad CPC)",
    systems: ["Commodore 64", "VIC-20", "ZX Spectrum", "Amstrad CPC", "MSX", "Apple II", "Amiga", "DOS"],
    buildTools: ["cl65", "sdcc", "nasm", "m68k-elf-gcc"],
    emulators: ["dosbox", "mame"],
    targetFps: 60,
    biosPolicy: "open-hle",
    repoSampleDirs: ["tools/game-console/targets/cc65-micro", "tools/game-console/targets/vic20", "tools/game-console/targets/msx", "tools/game-console/targets/dos"],
  },
  {
    rowId: 2859,
    targetId: "fantasy-indie-handhelds",
    label: "Fantasy and indie handhelds (TIC-80, Playdate, Arduboy, PICO-8 format)",
    systems: ["TIC-80", "Playdate", "Arduboy", "PICO-8"],
    buildTools: [],
    emulators: [],
    targetFps: 60,
    biosPolicy: "none",
    repoSampleDirs: ["tools/game-console/targets/tic80", "tools/game-console/targets/playdate", "tools/game-console/targets/arduboy"],
  },
  {
    rowId: 2864,
    targetId: "nintendo-oddities",
    label: "Nintendo oddities (Famicom Disk System, Pokemon Mini, Game & Watch LCD, Mega Duck)",
    systems: ["Famicom Disk System", "Pokemon Mini", "Game & Watch LCD", "Mega Duck"],
    buildTools: ["ca65"],
    emulators: ["mame"],
    targetFps: 60,
    biosPolicy: "open-hle",
    repoSampleDirs: ["tools/game-console/targets/megaduck"],
  },
  {
    rowId: 2865,
    targetId: "sega-addons-peripherals",
    label: "Sega add-ons and peripherals (Sega CD, Sega Pico, Dreamcast VMU, Neo Geo CD)",
    systems: ["Sega CD/Mega CD", "Sega Pico", "Dreamcast VMU", "Neo Geo CD"],
    buildTools: ["m68k-elf-gcc", "m68k-elf-objcopy"],
    emulators: ["mame"],
    targetFps: 50,
    biosPolicy: "open-hle",
    repoSampleDirs: ["tools/game-console/targets/pico"],
  },
  {
    rowId: 2867,
    targetId: "more-handhelds",
    label: "More handhelds (Neo Geo Pocket/Color, WonderSwan Color, Watara Supervision, Gamate, GP32)",
    systems: ["Neo Geo Pocket/Color", "WonderSwan Color", "Watara Supervision", "Tiger Game.com", "Gamate", "Nokia N-Gage", "GP32/GP2X/Pyra"],
    buildTools: ["ca65"],
    emulators: ["mame", "mednafen"],
    targetFps: 61,
    biosPolicy: "none",
    repoSampleDirs: ["tools/game-console/targets/svision", "tools/game-console/targets/wswan"],
  },
  {
    rowId: 2871,
    targetId: "graphing-calculators",
    label: "Graphing calculators (TI-83+/84+ CE, Casio fx-CG50, HP Prime, NumWorks)",
    systems: ["TI-83 Plus/84 Plus", "TI-84 Plus CE", "Casio fx-CG50", "HP Prime", "NumWorks"],
    buildTools: [],
    emulators: [],
    targetFps: 60,
    biosPolicy: "owner-dump-only",
    repoSampleDirs: ["tools/game-console/targets/ti84ce"],
  },
  {
    rowId: 2872,
    targetId: "fpga-hardware",
    label: "FPGA hardware (from-scratch Verilog/SystemVerilog console, Verilator + Yosys)",
    systems: ["MiSTer FPGA", "Analogue Pocket openFPGA", "Lattice iCE40 / Verilator"],
    buildTools: ["verilator", "yosys"],
    emulators: ["verilator"],
    targetFps: 60,
    biosPolicy: "none",
    repoSampleDirs: ["tools/game-console/targets/fpga"],
  },
];

const PROPRIETARY_BIOS_FILE_RE =
  /(?:^|[/\\])(?:scph-?\d+\.bin|bios[79]\.bin|firmware\.bin|gba_bios\.bin|sega_101\.bin|mpr-\d+\.ic\d+|dc_boot\.bin|dc_flash\.bin|disksys\.rom|5200\.rom|co19156\.u8|7800\.u7|c300558-001a\.u7|lynxboot\.img|lynx\.bin|jagboot\.rom|jagwave\.rom|kick\d*\.rom|ti8[34][a-z0-9_-]*\.rom|syscard\d\.pce|neogeo\.zip|ipl\.bin|mcpx_\d+\.\d+\.bin|complex_\d+\.bin|o2bios\.rom|sl90025\.rom|pcfx\.rom|iplrom\.dat|cgrom\.dat|fmtowns\.zip)$/iu;
const REMOTE_URL_RE = /^(?:https?|ftp):\/\//iu;
const OPEN_BIOS_ALLOW_RE = /(?:freebios|c-bios|cbios|emutos|altirra|aros|openbios|mkbios)/iu;

export interface OpenBiosPolicyResult {
  readonly allowed: boolean;
  readonly reason: string;
}

/** Fail-closed guard: refuses copyrighted BIOS/firmware filenames and remote BIOS download URLs. */
export function assertOpenBiosPolicy(candidatePathOrUrl: string): OpenBiosPolicyResult {
  const trimmed = candidatePathOrUrl.trim();
  if (!trimmed) return { allowed: false, reason: "Empty BIOS or ROM path." };
  if (REMOTE_URL_RE.test(trimmed)) {
    return { allowed: false, reason: "Never download BIOS or firmware images from the network; use open BIOS/HLE or an owner-provided local dump." };
  }
  if (PROPRIETARY_BIOS_FILE_RE.test(trimmed) && !OPEN_BIOS_ALLOW_RE.test(trimmed)) {
    return { allowed: false, reason: `Refused proprietary BIOS/firmware filename (${trimmed}); use open BIOS/HLE or explicit owner-supplied local media.` };
  }
  return { allowed: true, reason: OPEN_BIOS_ALLOW_RE.test(trimmed) ? "Open-source BIOS/HLE replacement allowed." : "Original homebrew artifact allowed." };
}

export function verifySegaRomHeader(rom: Uint8Array, variant: "sms" | "genesis" | "pico"): { ok: boolean; signature: string } {
  const decode = (start: number, length: number) =>
    Array.from(rom.subarray(start, start + length), (b) => String.fromCharCode(b)).join("");
  if (variant === "sms") {
    const signature = rom.length >= 0x7ff8 ? decode(0x7ff0, 8) : "";
    return { ok: signature === "TMR SEGA", signature };
  }
  const expected = variant === "pico" ? "SEGA PICO       " : "SEGA MEGA DRIVE ";
  const signature = rom.length >= 0x110 ? decode(0x100, 16) : "";
  return { ok: signature === expected, signature };
}

export function verifyC64PrgHeader(prg: Uint8Array): { ok: boolean; loadAddress: number } {
  if (prg.length < 4) return { ok: false, loadAddress: 0 };
  const loadAddress = prg[0]! | (prg[1]! << 8);
  return { ok: loadAddress === 0x0801, loadAddress };
}

/** Verifies Atari 8-bit `.xex` binary header (`0xFF 0xFF` magic) for row #2870. */
export function verifyAtariXexHeader(xex: Uint8Array): { ok: boolean } {
  return { ok: xex.length >= 6 && xex[0] === 0xff && xex[1] === 0xff };
}

/** Verifies Atari ST GEMDOS `.prg` header (`0x60 0x1A` magic) for row #2870. */
export function verifyAtariStPrgHeader(prg: Uint8Array): { ok: boolean } {
  return { ok: prg.length >= 28 && prg[0] === 0x60 && prg[1] === 0x1a };
}

export function assembleTic80LuaCartridge(title: string, author = "Orvlet"): string {
  const safeTitle = title.replace(/[\r\n]/gu, " ").trim() || "Orvlet Orb";
  const safeAuthor = author.replace(/[\r\n]/gu, " ").trim() || "Orvlet";
  return [
    `-- title:  ${safeTitle}`,
    `-- author: ${safeAuthor}`,
    "-- desc:   Original open-source TIC-80 homebrew cartridge",
    "-- script: lua",
    "",
    "local x, y, dx, dy, t = 40, 34, 2, 1, 0",
    "function TIC()",
    "  if btn(0) then y = math.max(8, y - 1) end",
    "  if btn(1) then y = math.min(128, y + 1) end",
    "  if btn(2) then x = math.max(8, x - 1) end",
    "  if btn(3) then x = math.min(232, x + 1) end",
    "  x = x + dx; y = y + dy",
    "  if x <= 8 or x >= 224 then dx = -dx end",
    "  if y <= 8 or y >= 120 then dy = -dy end",
    "  cls(1)",
    "  rect(x, y, 12, 12, 6)",
    `  print("${safeTitle}", 8, 8, 12)`,
    "  t = t + 1",
    "end",
    "",
  ].join("\n");
}

export function validateTic80LuaCartridge(source: string): { ok: boolean; missing: string[] } {
  const missing: string[] = [];
  if (!/^--\s*title:/mu.test(source)) missing.push("-- title:");
  if (!/^--\s*author:/mu.test(source)) missing.push("-- author:");
  if (!/^--\s*script:\s*lua/mu.test(source)) missing.push("-- script: lua");
  if (!/\bfunction\s+TIC\s*\(\s*\)/u.test(source)) missing.push("function TIC()");
  if (!/\bcls\s*\(/u.test(source)) missing.push("cls()");
  return { ok: missing.length === 0, missing };
}

/** Builds a valid TI-83/84 Plus CE `.8xp` program container header + checksum around raw payload bytes. */
export function buildTi8xpContainer(programName: string, body: Uint8Array): Uint8Array {
  const cleanName = programName.toUpperCase().replace(/[^A-Z0-9]/gu, "").slice(0, 8) || "ORVLET";
  const varDataLen = body.length + 2;
  const entry = new Uint8Array(17 + varDataLen);
  const view = new DataView(entry.buffer);
  view.setUint16(0, 0x000d, true);
  view.setUint16(2, varDataLen, true);
  entry[4] = 0x06; // Protected program type
  for (let i = 0; i < 8; i++) entry[5 + i] = i < cleanName.length ? cleanName.charCodeAt(i) : 0;
  entry[13] = 0x00; // Version
  entry[14] = 0x00; // RAM flag
  view.setUint16(15, varDataLen, true);
  view.setUint16(17, body.length, true);
  entry.set(body, 19);

  let checksum = 0;
  for (let i = 0; i < entry.length; i++) checksum = (checksum + entry[i]!) & 0xffff;

  const file = new Uint8Array(55 + entry.length + 2);
  const magic = "**TI83F*\x1a\x0a\x00";
  for (let i = 0; i < magic.length; i++) file[i] = magic.charCodeAt(i);
  const comment = "Orvlet open homebrew CE container";
  for (let i = 0; i < comment.length && i < 42; i++) file[11 + i] = comment.charCodeAt(i);
  new DataView(file.buffer).setUint16(53, entry.length, true);
  file.set(entry, 55);
  new DataView(file.buffer).setUint16(55 + entry.length, checksum, true);
  return file;
}

export const FpgaSimulationReportSchema = z.object({
  topModule: z.string().min(1),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  frames: z.number().int().positive(),
  fps: z.number().positive(),
  variedPixels: z.boolean(),
  framesDiffer: z.boolean(),
  audioEdges: z.number().int().nonnegative(),
  frameHashes: z.array(z.string().min(1)).min(2),
  yosysCells: z.number().int().positive(),
  yosysLut4: z.number().int().nonnegative(),
});
export type FpgaSimulationReport = z.infer<typeof FpgaSimulationReportSchema>;
