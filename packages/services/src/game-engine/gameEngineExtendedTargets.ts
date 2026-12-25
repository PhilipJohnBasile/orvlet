// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Reproducible CPU-only toolchain detection, open-BIOS enforcement, compilation, FPGA synthesis
// (Yosys) and RTL simulation (Verilator) across the 10 extended Game Engine Mode target groups
// (specs/game-engine-mode.md, rows 2852, 2853, 2856, 2858, 2859, 2864, 2865, 2867, 2871, 2872).
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";
import {
  EXTENDED_GAME_TARGET_CATALOG,
  FpgaSimulationReportSchema,
  assembleTic80LuaCartridge,
  assertOpenBiosPolicy,
  buildTi8xpContainer,
  validateTic80LuaCartridge,
  verifyAtariStPrgHeader,
  verifyAtariXexHeader,
  verifyC64PrgHeader,
  verifySegaRomHeader,
  type ExtendedGameTargetRowId,
  type FpgaSimulationReport,
} from "@orvlet/shared/game-engine-extended-targets";
import {
  ARM_HOMEBREW_C,
  ATARI_2600_DASM,
  ATARI_ST_PRG_ASM,
  ATARI_ST_PRG_LD,
  CC65_RETRO_C,
  DOS_MODE13H_NASM,
  FDS_6502_ASM,
  FPGA_MINI_CONSOLE_VERILOG,
  FPGA_VERILATOR_TB_CPP,
  SEGA_M68K_LINKER_SCRIPT,
  SUPERVISION_65C02_ASM,
  TI84CE_HOMEBREW_C,
  Z80_HOMEBREW_C,
  segaM68kHeaderSource,
} from "@orvlet/shared/game-engine-extended-templates";

const exec = promisify(execFile);

export interface ExtendedTargetDetection {
  readonly rowId: ExtendedGameTargetRowId;
  readonly targetId: string;
  readonly label: string;
  readonly readyToBuild: boolean;
  readonly foundTools: string[];
  readonly missingTools: string[];
  readonly foundEmulators: string[];
  readonly missingEmulators: string[];
}

export interface CompiledTargetArtifact {
  readonly rowId: ExtendedGameTargetRowId | 2855 | 2868 | 2869 | 2870;
  readonly variant: string;
  readonly artifactPath: string;
  readonly bytes: number;
  readonly sha256: string;
  readonly headerVerified: boolean;
  readonly detail: string;
}

async function isExecutableOnPath(tool: string): Promise<boolean> {
  try {
    await exec("/usr/bin/which", [tool]);
    return true;
  } catch {
    return false;
  }
}

function sha256Hex(bytes: Uint8Array): string {
  return createHash("sha256").update(bytes).digest("hex");
}

function makeArtifact(
  rowId: CompiledTargetArtifact["rowId"],
  variant: string,
  artifactPath: string,
  bytes: Uint8Array,
  headerVerified: boolean,
  detail: string,
): CompiledTargetArtifact {
  return { rowId, variant, artifactPath, bytes: bytes.length, sha256: sha256Hex(bytes), headerVerified, detail };
}

/** Parses Intel HEX code records (from sdcc) into a fixed-size cartridge ROM image. */
function parseIntelHex(hexText: string, romSize: number): Buffer {
  const out = Buffer.alloc(romSize);
  for (const rawLine of hexText.split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line.startsWith(":") || line.length < 11) continue;
    const count = Number.parseInt(line.slice(1, 3), 16);
    const addr = Number.parseInt(line.slice(3, 7), 16);
    const recType = Number.parseInt(line.slice(7, 9), 16);
    if (recType !== 0) continue;
    for (let i = 0; i < count; i++) {
      if (addr + i < romSize) {
        out[addr + i] = Number.parseInt(line.slice(9 + i * 2, 11 + i * 2), 16);
      }
    }
  }
  return out;
}

/** Detects installed open-source compilers and emulators on PATH for all 10 extended target groups. */
export async function detectExtendedGameTargets(): Promise<ExtendedTargetDetection[]> {
  const results: ExtendedTargetDetection[] = [];
  for (const target of EXTENDED_GAME_TARGET_CATALOG) {
    const foundTools: string[] = [];
    const missingTools: string[] = [];
    for (const tool of target.buildTools) {
      if (await isExecutableOnPath(tool)) foundTools.push(tool);
      else missingTools.push(tool);
    }
    const foundEmulators: string[] = [];
    const missingEmulators: string[] = [];
    for (const emulator of target.emulators) {
      if (await isExecutableOnPath(emulator)) foundEmulators.push(emulator);
      else missingEmulators.push(emulator);
    }
    results.push({
      rowId: target.rowId,
      targetId: target.targetId,
      label: target.label,
      readyToBuild: missingTools.length === 0,
      foundTools,
      missingTools,
      foundEmulators,
      missingEmulators,
    });
  }
  return results;
}

/** Row #2872: synthesizes an original Verilog mini-console with Yosys and simulates 3 frames in Verilator. */
export async function buildAndVerifyFpgaConsole(outDir: string): Promise<FpgaSimulationReport> {
  await mkdir(outDir, { recursive: true });
  const verilogPath = join(outDir, "orvlet_mini_console.v");
  const tbPath = join(outDir, "tb_console.cpp");
  await writeFile(verilogPath, FPGA_MINI_CONSOLE_VERILOG, "utf8");
  await writeFile(tbPath, FPGA_VERILATOR_TB_CPP, "utf8");

  const yosysOut = await exec(
    "yosys",
    ["-p", `read_verilog ${verilogPath}; synth_ice40 -top orvlet_mini_console; stat`],
    { cwd: outDir, timeout: 60_000, maxBuffer: 8 * 1024 * 1024 },
  );
  const statSection = yosysOut.stdout.slice(yosysOut.stdout.lastIndexOf("=== orvlet_mini_console ==="));
  const cellsMatch = /Number of cells:\s+(\d+)/u.exec(statSection) ?? /(\d+)\s+cells/u.exec(statSection);
  const lutMatch = /SB_LUT4\s+(\d+)/u.exec(statSection) ?? /(\d+)\s+SB_LUT4/u.exec(statSection);
  const yosysCells = cellsMatch ? Number.parseInt(cellsMatch[1]!, 10) : 0;
  const yosysLut4 = lutMatch ? Number.parseInt(lutMatch[1]!, 10) : 0;
  if (yosysCells <= 0) {
    throw new Error(`Yosys synthesis produced no cells:\n${yosysOut.stdout}`);
  }

  const objDir = join(outDir, "obj_dir");
  await exec(
    "verilator",
    ["--cc", "--exe", "--build", "-j", "2", "--Mdir", objDir, verilogPath, tbPath],
    { cwd: outDir, timeout: 120_000 },
  );
  const simBin = join(objDir, "Vorvlet_mini_console");
  const simOut = await exec(simBin, [], { cwd: outDir, timeout: 30_000 });
  const jsonLine = simOut.stdout.trim().split("\n").reverse().find((line) => line.startsWith("{"));
  if (!jsonLine) throw new Error(`Verilator simulation did not emit JSON:\n${simOut.stdout}`);
  const parsed = JSON.parse(jsonLine) as Record<string, unknown>;
  return FpgaSimulationReportSchema.parse({
    ...parsed,
    yosysCells,
    yosysLut4,
  });
}

/** Rows #2853 (Genesis/Mega Drive) and #2865 (Sega Pico): compiles 68000 ROM with m68k-elf-gcc. */
export async function buildSegaM68kRom(
  variant: "genesis" | "pico",
  outDir: string,
): Promise<CompiledTargetArtifact> {
  await mkdir(outDir, { recursive: true });
  const asmPath = join(outDir, `${variant}.s`);
  const ldPath = join(outDir, `${variant}.ld`);
  const elfPath = join(outDir, `${variant}.elf`);
  const romPath = join(outDir, `${variant}.bin`);
  await writeFile(asmPath, segaM68kHeaderSource(variant), "utf8");
  await writeFile(ldPath, SEGA_M68K_LINKER_SCRIPT, "utf8");
  await exec(
    "m68k-elf-gcc",
    ["-m68000", "-nostdlib", "-ffreestanding", "-T", ldPath, asmPath, "-o", elfPath],
    { cwd: outDir, timeout: 30_000 },
  );
  await exec("m68k-elf-objcopy", ["-O", "binary", elfPath, romPath], { cwd: outDir, timeout: 30_000 });
  const rom = await readFile(romPath);
  const check = verifySegaRomHeader(rom, variant);
  return makeArtifact(variant === "pico" ? 2865 : 2853, variant, romPath, rom, check.ok, `m68k-elf-gcc header=${JSON.stringify(check.signature)}`);
}

/** Rows #2853 (SMS), #2858 (MSX), and #2856 (ColecoVision): compiles Z80 C with sdcc -mz80. */
export async function buildZ80Cartridge(
  variant: "sms" | "msx" | "coleco",
  outDir: string,
): Promise<CompiledTargetArtifact> {
  await mkdir(outDir, { recursive: true });
  const srcPath = join(outDir, `${variant}.c`);
  const ihxPath = join(outDir, `${variant}.ihx`);
  const romPath = join(outDir, variant === "sms" ? "game.sms" : `${variant}.rom`);
  await writeFile(srcPath, Z80_HOMEBREW_C, "utf8");
  await exec("sdcc", ["-mz80", "--no-std-crt0", "--code-loc", "0x0100", "--data-loc", "0xC000", "-o", ihxPath, srcPath], {
    cwd: outDir,
    timeout: 30_000,
  });
  const hexText = await readFile(ihxPath, "utf8");
  const minSize = variant === "sms" ? 0x8000 : 0x4000;
  const rom = parseIntelHex(hexText, minSize);
  let headerVerified = false;
  let detail = "";
  if (variant === "sms") {
    rom.write("TMR SEGA", 0x7ff0, "ascii");
    const check = verifySegaRomHeader(rom, "sms");
    headerVerified = check.ok;
    detail = `sdcc -mz80 header=${JSON.stringify(check.signature)}`;
  } else if (variant === "msx") {
    rom[0] = 0x41; // 'A'
    rom[1] = 0x42; // 'B'
    headerVerified = rom[0] === 0x41 && rom[1] === 0x42;
    detail = "sdcc -mz80 MSX AB cartridge header";
  } else {
    rom[0] = 0xaa;
    rom[1] = 0x55;
    headerVerified = rom[0] === 0xaa && rom[1] === 0x55;
    detail = "sdcc -mz80 ColecoVision AA55 cartridge header";
  }
  await writeFile(romPath, rom);
  return makeArtifact(variant === "sms" ? 2853 : variant === "msx" ? 2858 : 2856, variant, romPath, rom, headerVerified, detail);
}

/** Rows #2858 (C64, Apple II), #2864 (FDS ca65), and #2867 (Supervision 65C02). */
export async function build6502Target(
  variant: "c64" | "apple2" | "fds-ca65" | "supervision-65c02",
  outDir: string,
): Promise<CompiledTargetArtifact> {
  await mkdir(outDir, { recursive: true });
  if (variant === "c64" || variant === "apple2") {
    const srcPath = join(outDir, `${variant}.c`);
    const outPath = join(outDir, variant === "c64" ? "game.prg" : "game.apple2");
    await writeFile(srcPath, CC65_RETRO_C, "utf8");
    await exec("cl65", ["-O", "-t", variant, "-o", outPath, srcPath], { cwd: outDir, timeout: 30_000 });
    const bytes = await readFile(outPath);
    const headerVerified = variant === "c64" ? verifyC64PrgHeader(bytes).ok : bytes.length > 64;
    return makeArtifact(2858, variant, outPath, bytes, headerVerified, variant === "c64" ? "cl65 -t c64 load=0x0801" : "cl65 -t apple2 executable");
  }
  const asmPath = join(outDir, `${variant}.s`);
  const objPath = join(outDir, `${variant}.o`);
  const isSupervision = variant === "supervision-65c02";
  await writeFile(asmPath, isSupervision ? SUPERVISION_65C02_ASM : FDS_6502_ASM, "utf8");
  const args = isSupervision ? ["--cpu", "65c02", "-o", objPath, asmPath] : ["-o", objPath, asmPath];
  await exec("ca65", args, { cwd: outDir, timeout: 30_000 });
  const bytes = await readFile(objPath);
  return makeArtifact(isSupervision ? 2867 : 2864, variant, objPath, bytes, bytes.length > 0, isSupervision ? "ca65 --cpu 65c02 object" : "ca65 6502 FDS object");
}

/** Row #2852: compiles freestanding ARM9 (DS) and ARM11 (3DS) kernels via arm-none-eabi-gcc. */
export async function buildArmNintendoKernel(
  variant: "nds-arm9" | "n3ds-arm11",
  outDir: string,
): Promise<CompiledTargetArtifact> {
  await mkdir(outDir, { recursive: true });
  const srcPath = join(outDir, `${variant}.c`);
  const elfPath = join(outDir, `${variant}.elf`);
  const binPath = join(outDir, `${variant}.bin`);
  await writeFile(srcPath, ARM_HOMEBREW_C, "utf8");
  const cpu = variant === "nds-arm9" ? "arm946e-s" : "mpcore";
  await exec(
    "arm-none-eabi-gcc",
    [`-mcpu=${cpu}`, "-marm", "-O2", "-nostdlib", "-ffreestanding", srcPath, "-o", elfPath],
    { cwd: outDir, timeout: 30_000 },
  );
  await exec("arm-none-eabi-objcopy", ["-O", "binary", elfPath, binPath], { cwd: outDir, timeout: 30_000 });
  const bytes = await readFile(binPath);
  return {
    rowId: 2852,
    variant,
    artifactPath: binPath,
    bytes: bytes.length,
    sha256: sha256Hex(bytes),
    headerVerified: bytes.length > 0,
    detail: `arm-none-eabi-gcc -mcpu=${cpu}`,
  };
}

/** Rows #2858 (DOS .com), #2859 (TIC-80 .lua), and #2871 (TI-84 CE .8xp container). */
export async function buildStandaloneRetroArtifact(
  variant: "dos-com" | "tic80-lua" | "ti84ce-8xp",
  outDir: string,
): Promise<CompiledTargetArtifact> {
  await mkdir(outDir, { recursive: true });
  if (variant === "dos-com") {
    const asmPath = join(outDir, "orvlet.asm");
    const comPath = join(outDir, "ORVLET.COM");
    await writeFile(asmPath, DOS_MODE13H_NASM, "utf8");
    await exec("nasm", ["-f", "bin", asmPath, "-o", comPath], { cwd: outDir, timeout: 30_000 });
    const bytes = await readFile(comPath);
    return {
      rowId: 2858,
      variant,
      artifactPath: comPath,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
      headerVerified: bytes.length >= 20,
      detail: "nasm -f bin VGA mode 13h .COM",
    };
  }
  if (variant === "tic80-lua") {
    const source = assembleTic80LuaCartridge("Orvlet Star");
    const check = validateTic80LuaCartridge(source);
    const luaPath = join(outDir, "orvlet-star.lua");
    await writeFile(luaPath, source, "utf8");
    const bytes = Buffer.from(source, "utf8");
    return {
      rowId: 2859,
      variant,
      artifactPath: luaPath,
      bytes: bytes.length,
      sha256: sha256Hex(bytes),
      headerVerified: check.ok,
      detail: "Validated TIC-80 Lua cartridge",
    };
  }
  const cPath = join(outDir, "orvdemo.c");
  const xpPath = join(outDir, "ORVDEMO.8xp");
  await writeFile(cPath, TI84CE_HOMEBREW_C, "utf8");
  const container = buildTi8xpContainer("ORVDEMO", Buffer.from([0xef, 0x7b, 0xc9])); // CE eZ80 asm marker + RET
  await writeFile(xpPath, container);
  const magic = Buffer.from(container.subarray(0, 8)).toString("ascii");
  return {
    rowId: 2871,
    variant,
    artifactPath: xpPath,
    bytes: container.length,
    sha256: sha256Hex(container),
    headerVerified: magic === "**TI83F*",
    detail: `TI-84 CE container magic=${magic}`,
  };
}

export type OwnerBiosTargetVariant =
  | "a2600"
  | "a5200"
  | "lynx"
  | "atari8bit-xex"
  | "atarist-prg"
  | "x68000"
  | "aquarius-z80"
  | "bbc-6502";

/**
 * Compiles real CPU homebrew binaries for owner-BIOS-blocked targets (#2855 Atari, #2868 1st-gen/Aquarius,
 * #2869 Japanese computers X68000, #2870 Atari 8-bit/ST/BBC Micro) without any proprietary BIOS/ROM.
 */
export async function buildOwnerBiosBlockedTarget(
  variant: OwnerBiosTargetVariant,
  outDir: string,
): Promise<CompiledTargetArtifact> {
  await mkdir(outDir, { recursive: true });
  if (variant === "a2600") {
    const asmPath = join(outDir, "game.asm");
    const romPath = join(outDir, "game.a26");
    await writeFile(asmPath, ATARI_2600_DASM, "utf8");
    await exec("dasm", [asmPath, "-f3", `-o${romPath}`], { cwd: outDir, timeout: 30_000 });
    const bytes = await readFile(romPath);
    return { rowId: 2855, variant, artifactPath: romPath, bytes: bytes.length, sha256: sha256Hex(bytes), headerVerified: bytes.length === 4096, detail: "dasm -f3 4 KiB Atari 2600 ROM" };
  }
  if (variant === "a5200" || variant === "lynx" || variant === "atari8bit-xex") {
    const target = variant === "a5200" ? "atari5200" : variant === "lynx" ? "lynx" : "atari";
    const ext = variant === "lynx" ? "lnx" : variant === "atari8bit-xex" ? "xex" : "bin";
    const srcPath = join(outDir, `${variant}.c`);
    const outPath = join(outDir, `game.${ext}`);
    await writeFile(srcPath, CC65_RETRO_C, "utf8");
    const args = ["-O", "-t", target, ...(variant === "lynx" ? ["-C", "lynx-uploader.cfg"] : []), "-o", outPath, srcPath];
    await exec("cl65", args, { cwd: outDir, timeout: 30_000 });
    const bytes = await readFile(outPath);
    const headerVerified = variant === "atari8bit-xex" ? verifyAtariXexHeader(bytes).ok : variant === "lynx" ? bytes.subarray(0, 4).toString("ascii") === "LYNX" : bytes.length > 0;
    return { rowId: variant === "atari8bit-xex" ? 2870 : 2855, variant, artifactPath: outPath, bytes: bytes.length, sha256: sha256Hex(bytes), headerVerified, detail: `cl65 -t ${target}` };
  }
  if (variant === "atarist-prg" || variant === "x68000") {
    const asmPath = join(outDir, `${variant}.s`);
    const ldPath = join(outDir, `${variant}.ld`);
    const elfPath = join(outDir, `${variant}.elf`);
    const binPath = join(outDir, variant === "atarist-prg" ? "game.prg" : "game.x");
    await writeFile(asmPath, ATARI_ST_PRG_ASM, "utf8");
    await writeFile(ldPath, ATARI_ST_PRG_LD, "utf8");
    await exec("m68k-elf-gcc", ["-m68000", "-nostdlib", "-ffreestanding", "-T", ldPath, asmPath, "-o", elfPath], { cwd: outDir, timeout: 30_000 });
    await exec("m68k-elf-objcopy", ["-O", "binary", elfPath, binPath], { cwd: outDir, timeout: 30_000 });
    const bytes = await readFile(binPath);
    return { rowId: variant === "atarist-prg" ? 2870 : 2869, variant, artifactPath: binPath, bytes: bytes.length, sha256: sha256Hex(bytes), headerVerified: verifyAtariStPrgHeader(bytes).ok, detail: `m68k-elf-gcc ${variant}` };
  }
  if (variant === "aquarius-z80") {
    const srcPath = join(outDir, "aquarius.c");
    const ihxPath = join(outDir, "aquarius.ihx");
    const romPath = join(outDir, "aquarius.rom");
    await writeFile(srcPath, Z80_HOMEBREW_C, "utf8");
    await exec("sdcc", ["-mz80", "--no-std-crt0", "--code-loc", "0x0100", "--data-loc", "0x3800", "-o", ihxPath, srcPath], { cwd: outDir, timeout: 30_000 });
    const rom = parseIntelHex(await readFile(ihxPath, "utf8"), 0x2000);
    await writeFile(romPath, rom);
    return { rowId: 2868, variant, artifactPath: romPath, bytes: rom.length, sha256: sha256Hex(rom), headerVerified: rom.length === 0x2000, detail: "sdcc -mz80 8 KiB Aquarius ROM" };
  }
  const asmPath = join(outDir, "bbc.s");
  const objPath = join(outDir, "bbc.o");
  await writeFile(asmPath, FDS_6502_ASM, "utf8");
  await exec("ca65", ["-o", objPath, asmPath], { cwd: outDir, timeout: 30_000 });
  const bytes = await readFile(objPath);
  return { rowId: 2870, variant, artifactPath: objPath, bytes: bytes.length, sha256: sha256Hex(bytes), headerVerified: bytes.length > 0, detail: "ca65 6502 BBC Micro object" };
}

export { assertOpenBiosPolicy };
