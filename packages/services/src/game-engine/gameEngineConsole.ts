// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Console targets built and run in a real emulator (specs/game-engine-mode.md "Console emulator targets", rows 2852-2873,
// 2880). Fidelity is `emulated`: a ROM is assembled or compiled with a toolchain found on this Mac, then run headless in
// libmgba through tools/game-console/mgba-harness.c. No BIOS, firmware or commercial ROM is used or shipped.
import { execFile } from "node:child_process";
import { mkdir, readFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

const exec = promisify(execFile);

export type ConsoleTargetId = "game-boy" | "game-boy-advance";

/** Sample sources: the display sample and the battery-save sample (row 2883). */
export type GameBoySample = "gb-original" | "gb-save";
export type GbaSample = "gba-original" | "gba-save";

export interface ConsoleToolchain {
  id: ConsoleTargetId;
  label: string;
  /** Executables that must be on PATH to build. */
  buildTools: readonly string[];
  rom: string;
}

export const CONSOLE_TOOLCHAINS: readonly ConsoleToolchain[] = [
  { id: "game-boy", label: "Game Boy (RGBDS + libmgba)", buildTools: ["rgbasm", "rgblink", "rgbfix"], rom: "game.gb" },
  { id: "game-boy-advance", label: "Game Boy Advance (arm-none-eabi-gcc + libmgba)", buildTools: ["arm-none-eabi-gcc", "arm-none-eabi-objcopy"], rom: "game.gba" },
];

export const EmulatorReportSchema = z.object({
  title: z.string(),
  width: z.number().int().positive(),
  height: z.number().int().positive(),
  frames: z.number().int().nonnegative(),
  frameCycles: z.number().int().positive(),
  cycles: z.number().nonnegative(),
  pc: z.number().int().nonnegative(),
  sp: z.number().int().nonnegative(),
  hash: z.string(),
  variedPixels: z.boolean(),
  breakHit: z.boolean(),
  steps: z.number().int().nonnegative(),
  mem: z.string().optional(),
});
export type EmulatorReport = z.infer<typeof EmulatorReportSchema>;

export interface DebugQuery {
  /** Stop the first time the program counter reaches this address. */
  breakAt?: number;
  /** Dump `length` bytes at `address` from the emulated bus (VRAM, OAM, palettes, I/O, work RAM). */
  read?: { address: number; length: number };
  /** Attach this file as the cartridge battery save: created if missing, loaded at power-on, written back at power-off. */
  save?: string;
}

async function onPath(tool: string): Promise<boolean> {
  try {
    await exec("/usr/bin/which", [tool]);
    return true;
  } catch {
    return false;
  }
}

export async function detectConsoleTargets(): Promise<Array<{ id: ConsoleTargetId; label: string; ready: boolean; missing: string[] }>> {
  const out = [];
  for (const t of CONSOLE_TOOLCHAINS) {
    const missing: string[] = [];
    for (const tool of t.buildTools) if (!(await onPath(tool))) missing.push(tool);
    out.push({ id: t.id, label: t.label, ready: missing.length === 0, missing });
  }
  return out;
}

/** Compile the emulator harness against the user's libmgba (Homebrew). Returns the harness path. */
export async function buildHarness(harnessSource: string, outPath: string, prefix = "/opt/homebrew"): Promise<string> {
  await mkdir(dirname(outPath), { recursive: true });
  await exec("clang", [harnessSource, "-o", outPath, `-I${prefix}/include`, `-L${prefix}/lib`, "-lmgba", `-Wl,-rpath,${prefix}/lib`]);
  return outPath;
}

export interface ConsoleBuildInput {
  target: ConsoleTargetId;
  /** Directory with the sources (`.asm` for Game Boy; `.c`, `crt0.s`, linker script for GBA). */
  sourceDir: string;
  outDir: string;
  /** Game Boy only: which sample to assemble (default `gb-original`). */
  sample?: GameBoySample;
  /** GBA only: which sample to compile (default `gba-original`). */
  gbaSample?: GbaSample;
}

export async function buildConsoleRom(input: ConsoleBuildInput): Promise<string> {
  await mkdir(input.outDir, { recursive: true });
  const toolchain = CONSOLE_TOOLCHAINS.find((t) => t.id === input.target);
  if (!toolchain) throw new Error(`Unknown console target: ${input.target}`);
  const rom = join(input.outDir, toolchain.rom);
  if (input.target === "game-boy") {
    const obj = join(input.outDir, "game.o");
    const sample = input.sample ?? "gb-original";
    await exec("rgbasm", ["-o", obj, join(input.sourceDir, `${sample}.asm`)]);
    await exec("rgblink", ["-o", rom, obj]);
    // -m/-r are only given for the save sample; its header already carries the cartridge type and RAM size.
    await exec("rgbfix", sample === "gb-save" ? ["-v", "-p0", "-m", "MBC1+RAM+BATTERY", "-r", "2", rom] : ["-v", "-p0", rom]);
    return rom;
  }
  const elf = join(input.outDir, "game.elf");
  await exec("arm-none-eabi-gcc", ["-mcpu=arm7tdmi", "-marm", "-O2", "-nostdlib", "-ffreestanding", "-T", join(input.sourceDir, "gba.ld"), join(input.sourceDir, "gba-crt0.s"), join(input.sourceDir, `${input.gbaSample ?? "gba-original"}.c`), "-o", elf]);
  const raw = join(input.outDir, "game.bin");
  await exec("arm-none-eabi-objcopy", ["-O", "binary", elf, raw]);
  // Pad past 256 KiB (otherwise an emulator treats the image as a multiboot upload) and fix the header checksum.
  const bytes = Buffer.alloc(0x80000);
  (await readFile(raw)).copy(bytes);
  let sum = 0;
  for (let i = 0xa0; i < 0xbd; i++) sum = (sum - bytes[i]!) & 0xff;
  bytes[0xbd] = (sum - 0x19) & 0xff;
  const { writeFile } = await import("node:fs/promises");
  await writeFile(rom, bytes);
  return rom;
}

export async function runInEmulator(harness: string, rom: string, frames: number, ppmOut: string, query: DebugQuery = {}): Promise<EmulatorReport> {
  const args = [rom, String(frames), ppmOut];
  if (query.breakAt !== undefined) args.push("--break", `0x${query.breakAt.toString(16)}`);
  if (query.read) args.push("--read", `0x${query.read.address.toString(16)}:${query.read.length}`);
  if (query.save) args.push("--sav", query.save);
  const { stdout } = await exec(harness, args, { timeout: 60_000 });
  // libmgba may log warnings to stdout ahead of the harness's own JSON line, so read the last JSON line.
  const line = stdout.trim().split("\n").reverse().find((entry) => entry.startsWith("{"));
  return EmulatorReportSchema.parse(JSON.parse(line ?? stdout.trim()));
}
