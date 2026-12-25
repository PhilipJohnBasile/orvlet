// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// The emulator debugger behind the game tools (specs/game-engine-mode.md, "Emulator debugger tools", row 2880). It
// compiles the libmgba harness once, keeps one emulated machine per session on stdio, resolves symbols written by the
// assembler or linker, and turns video memory into decoded views. Nothing is downloaded; no BIOS or third-party ROM.
import { execFile, spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createHash } from "node:crypto";
import { access, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { basename, dirname, extname, join } from "node:path";
import { promisify } from "node:util";
import { encodeRgbaPng } from "../game-engine/gameEngineAssets.js";
import { MGBA_DEBUG_HARNESS_SOURCE } from "./consoleDebuggerSource.js";
import {
  gbBackground,
  gbPalettes,
  gbSprites,
  gbTileSheet,
  gbVideoState,
  gbaPalettes,
  gbaSprites,
  gbaTileSheet,
  gbaVideoState,
  paletteImage,
  scaleImage,
  type ConsoleVideoState,
  type PaletteView,
  type SpriteView,
  type ViewImage,
} from "./consoleViews.js";

const exec = promisify(execFile);

const exists = (path: string) => access(path).then(() => true, () => false);

/** The Homebrew (or user-given) prefix that holds libmgba's headers and library, or null. */
export async function findMgbaPrefix(env: NodeJS.ProcessEnv = process.env): Promise<string | null> {
  for (const prefix of [env.ORVLET_MGBA_PREFIX, "/opt/homebrew", "/usr/local"]) {
    if (prefix && (await exists(join(prefix, "include/mgba/core/core.h")))) return prefix;
  }
  return null;
}

/** Compiles the debugger harness into `cacheDir` (once per source version) and returns the executable. */
export async function ensureDebugHarness(cacheDir: string, env: NodeJS.ProcessEnv = process.env): Promise<string> {
  const prefix = await findMgbaPrefix(env);
  if (!prefix) throw new Error("The emulator debugger needs libmgba, which was not found. Install mGBA yourself (for example `brew install mgba`) and try again.");
  const tag = createHash("sha256").update(MGBA_DEBUG_HARNESS_SOURCE).update(prefix).digest("hex").slice(0, 12);
  const binary = join(cacheDir, `mgba-debug-${tag}`);
  if (await exists(binary)) return binary;
  await mkdir(cacheDir, { recursive: true });
  const source = join(cacheDir, `mgba-debug-${tag}.c`);
  await writeFile(source, MGBA_DEBUG_HARNESS_SOURCE, "utf8");
  const staging = `${binary}.${process.pid}.tmp`;
  await exec("clang", ["-O1", source, "-o", staging, `-I${prefix}/include`, `-L${prefix}/lib`, "-lmgba", `-Wl,-rpath,${prefix}/lib`], { timeout: 120_000 });
  await rename(staging, binary);
  return binary;
}

export interface EmulatorInfo {
  platform: "gb" | "gba";
  title: string;
  width: number;
  height: number;
  frameCycles: number;
  frequency: number;
}

export type EmulatorReply = Record<string, unknown> & { ok: boolean };

/** One emulated machine. Commands are answered in order; a failed command rejects with the harness's message. */
export class EmulatorSession {
  private queue: Promise<unknown> = Promise.resolve();
  private pending: ((line: string) => void) | null = null;
  private buffer = "";
  private closed = false;
  private stderr = "";

  private constructor(
    private readonly child: ChildProcessWithoutNullStreams,
    readonly rom: string,
    public info: EmulatorInfo,
  ) {}

  static async open(harness: string, rom: string, options: { save?: string } = {}): Promise<EmulatorSession> {
    const child = spawn(harness, options.save ? [rom, "--sav", options.save] : [rom], { stdio: ["pipe", "pipe", "pipe"] });
    const session = new EmulatorSession(child, rom, { platform: "gb", title: "", width: 0, height: 0, frameCycles: 0, frequency: 0 });
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk: string) => session.onData(chunk));
    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk: string) => {
      session.stderr = (session.stderr + chunk).slice(-2000);
    });
    child.on("exit", () => {
      session.closed = true;
      session.pending?.(JSON.stringify({ ok: false, error: `The emulator stopped. ${session.stderr.trim()}`.trim() }));
    });
    child.on("error", (error) => {
      session.closed = true;
      session.pending?.(JSON.stringify({ ok: false, error: error.message }));
    });
    const ready = await session.receive();
    const info = JSON.parse(ready) as EmulatorReply & EmulatorInfo;
    if (!info.ok) throw new Error(String(info.error ?? "The emulator did not start."));
    session.info = { platform: info.platform, title: info.title, width: info.width, height: info.height, frameCycles: info.frameCycles, frequency: info.frequency };
    return session;
  }

  private onData(chunk: string): void {
    this.buffer += chunk;
    for (;;) {
      const end = this.buffer.indexOf("\n");
      if (end < 0) return;
      const line = this.buffer.slice(0, end).trim();
      this.buffer = this.buffer.slice(end + 1);
      // libmgba may log to stdout; only the harness writes JSON lines.
      if (!line.startsWith("{")) continue;
      const deliver = this.pending;
      this.pending = null;
      deliver?.(line);
    }
  }

  private receive(timeoutMs = 120_000): Promise<string> {
    return new Promise((resolve, reject) => {
      if (this.closed) {
        reject(new Error(`The emulator is not running. ${this.stderr.trim()}`.trim()));
        return;
      }
      const timer = setTimeout(() => {
        this.pending = null;
        reject(new Error("The emulator did not answer in time."));
      }, timeoutMs);
      this.pending = (line) => {
        clearTimeout(timer);
        resolve(line);
      };
    });
  }

  /** Sends one harness command line and returns its parsed reply. */
  command(line: string): Promise<EmulatorReply> {
    const run = async (): Promise<EmulatorReply> => {
      if (this.closed) throw new Error("The emulator session is closed.");
      if (/[\r\n]/u.test(line)) throw new Error("A debugger command is one line.");
      const answer = this.receive();
      this.child.stdin.write(`${line}\n`);
      const reply = JSON.parse(await answer) as EmulatorReply;
      if (!reply.ok) throw new Error(String(reply.error ?? "The emulator refused that command."));
      return reply;
    };
    const next = this.queue.then(run, run);
    this.queue = next.catch(() => undefined);
    return next;
  }

  async read(address: number, length: number): Promise<Uint8Array> {
    const reply = await this.command(`read ${address} ${length}`);
    return Uint8Array.from(Buffer.from(String(reply.hex), "hex"));
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    this.child.stdin.end("quit\n");
    await new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.child.kill("SIGKILL");
        resolve();
      }, 2000);
      this.child.once("exit", () => {
        clearTimeout(timer);
        resolve();
      });
    });
  }
}

// ---------------------------------------------------------------------------------------------------------------
// Symbols
// ---------------------------------------------------------------------------------------------------------------

export interface SymbolTable {
  byName: Map<string, number>;
  /** Sorted by address. */
  byAddress: { address: number; name: string }[];
}

export function parseSymbols(text: string, kind: "rgbds" | "nm"): SymbolTable {
  const byName = new Map<string, number>();
  for (const line of text.split("\n")) {
    const match = kind === "rgbds" ? /^([0-9a-f]{2,4}):([0-9a-f]{4})\s+(\S+)/iu.exec(line) : /^([0-9a-f]{8})\s+[A-Za-z]\s+(\S+)/u.exec(line);
    if (!match) continue;
    const name = kind === "rgbds" ? match[3]! : match[2]!;
    const address = Number.parseInt(kind === "rgbds" ? match[2]! : match[1]!, 16);
    if (!name.startsWith("$") && !byName.has(name)) byName.set(name, address);
  }
  const byAddress = [...byName].map(([name, address]) => ({ name, address })).sort((a, b) => a.address - b.address);
  return { byName, byAddress };
}

/** Loads `<rom>.sym` (RGBDS) or the symbols of `<rom>.elf` (GNU nm) when the build left one beside the ROM. */
export async function loadSymbols(rom: string): Promise<SymbolTable> {
  const stem = join(dirname(rom), basename(rom, extname(rom)));
  const sym = await readFile(`${stem}.sym`, "utf8").catch(() => null);
  if (sym !== null) return parseSymbols(sym, "rgbds");
  if (await exists(`${stem}.elf`)) {
    const listing = await exec("arm-none-eabi-nm", [`${stem}.elf`], { timeout: 30_000 }).then((result) => result.stdout, () => "");
    return parseSymbols(listing, "nm");
  }
  return { byName: new Map(), byAddress: [] };
}

/** Accepts a number, `0x1234`, `$1234`, decimal text or a symbol name. */
export function resolveAddress(input: string | number, symbols: SymbolTable): number {
  if (typeof input === "number") return input >>> 0;
  const text = input.trim();
  if (/^(0x|\$)[0-9a-f]+$/iu.test(text)) return Number.parseInt(text.replace(/^(0x|\$)/iu, ""), 16) >>> 0;
  if (/^[0-9]+$/u.test(text)) return Number.parseInt(text, 10) >>> 0;
  const found = symbols.byName.get(text);
  if (found === undefined) {
    const close = [...symbols.byName.keys()].filter((name) => name.toLowerCase().includes(text.toLowerCase())).slice(0, 8);
    throw new Error(`No symbol named "${text}".${close.length ? ` Close names: ${close.join(", ")}.` : symbols.byName.size ? "" : " This ROM has no symbol file; give an address."}`);
  }
  return found >>> 0;
}

/** `name+offset` of the last symbol at or before the address. */
export function nearestSymbol(address: number, symbols: SymbolTable): string | null {
  let best: { address: number; name: string } | null = null;
  for (const entry of symbols.byAddress) {
    if (entry.address > address) break;
    best = entry;
  }
  if (!best || address - best.address > 0x4000) return null;
  return address === best.address ? best.name : `${best.name}+${address - best.address}`;
}

export const formatAddress = (address: number, platform: "gb" | "gba") => (platform === "gb" ? `$${address.toString(16).padStart(4, "0")}` : `0x${address.toString(16).padStart(8, "0")}`);

// ---------------------------------------------------------------------------------------------------------------
// ROM builds
// ---------------------------------------------------------------------------------------------------------------

const GBA_CRT0 = String.raw`.section .text.start,"ax"
.arm
.global _start
_start:
  b 1f
  .fill 156,1,0xAA
  .ascii "ORVLETGAME  "
  .ascii "ORVG"
  .ascii "01"
  .byte 0x96
  .fill 29,1,0
1: ldr sp,=0x03007F00
  bl main
2: b 2b
.ltorg
`;

const GBA_LINKER = `ENTRY(_start)
MEMORY { rom (rx) : ORIGIN = 0x08000000, LENGTH = 32M  ram (rwx) : ORIGIN = 0x02000000, LENGTH = 256K }
SECTIONS { .text : { *(.text.start) *(.text*) *(.rodata*) } > rom
 .data : { *(.data*) } > ram AT > rom
 .bss : { *(.bss*) *(COMMON) } > ram }
`;

export interface DebugRomBuild {
  platform: "gb" | "gba";
  rom: string;
  symbols: number;
  log: string;
}

async function toolLog(command: string, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout, stderr } = await exec(command, args, { cwd, timeout: 120_000 });
    return `${stdout}${stderr}`.trim();
  } catch (error) {
    const failure = error as { stdout?: string; stderr?: string; code?: string | number; message: string };
    if (failure.code === "ENOENT") throw new Error(`${command} is not installed on this Mac.`);
    throw new Error(`${command} failed:\n${`${failure.stdout ?? ""}${failure.stderr ?? ""}`.trim() || failure.message}`);
  }
}

/**
 * Builds a debuggable ROM beside its symbols: a `.asm` source with RGBDS for the Game Boy, a `.c` source with
 * arm-none-eabi-gcc for the GBA (the project's own `gba-crt0.s` and `gba.ld` are used when present).
 */
export async function buildDebugRom(params: { source: string; outDir: string; mapper?: string }): Promise<DebugRomBuild> {
  const kind = extname(params.source).toLowerCase();
  await mkdir(params.outDir, { recursive: true });
  const stem = join(params.outDir, basename(params.source, extname(params.source)));
  const cwd = dirname(params.source);
  const logs: string[] = [];
  if (kind === ".asm" || kind === ".s" || kind === ".z80") {
    logs.push(await toolLog("rgbasm", ["-o", `${stem}.o`, params.source], cwd));
    logs.push(await toolLog("rgblink", ["-n", `${stem}.sym`, "-m", `${stem}.map`, "-o", `${stem}.gb`, `${stem}.o`], cwd));
    logs.push(await toolLog("rgbfix", params.mapper ? ["-v", "-p0", "-m", params.mapper, `${stem}.gb`] : ["-v", "-p0", `${stem}.gb`], cwd));
    await rm(`${stem}.o`, { force: true });
    const symbols = parseSymbols(await readFile(`${stem}.sym`, "utf8"), "rgbds");
    return { platform: "gb", rom: `${stem}.gb`, symbols: symbols.byName.size, log: logs.filter(Boolean).join("\n") };
  }
  if (kind === ".c") {
    const crt0 = (await exists(join(cwd, "gba-crt0.s"))) ? join(cwd, "gba-crt0.s") : join(params.outDir, "gba-crt0.s");
    const linker = (await exists(join(cwd, "gba.ld"))) ? join(cwd, "gba.ld") : join(params.outDir, "gba.ld");
    if (crt0.startsWith(params.outDir)) await writeFile(crt0, GBA_CRT0, "utf8");
    if (linker.startsWith(params.outDir)) await writeFile(linker, GBA_LINKER, "utf8");
    logs.push(await toolLog("arm-none-eabi-gcc", ["-mcpu=arm7tdmi", "-marm", "-O2", "-g", "-nostdlib", "-ffreestanding", "-T", linker, crt0, params.source, "-o", `${stem}.elf`, "-lgcc"], cwd));
    logs.push(await toolLog("arm-none-eabi-objcopy", ["-O", "binary", `${stem}.elf`, `${stem}.bin`], cwd));
    // Pad past 256 KiB (a smaller image is taken for a multiboot upload) and fix the header complement check.
    const image = Buffer.alloc(0x80000);
    (await readFile(`${stem}.bin`)).copy(image);
    let sum = 0;
    for (let i = 0xa0; i < 0xbd; i += 1) sum = (sum - image[i]!) & 0xff;
    image[0xbd] = (sum - 0x19) & 0xff;
    await writeFile(`${stem}.gba`, image);
    await rm(`${stem}.bin`, { force: true });
    const symbols = await loadSymbols(`${stem}.gba`);
    return { platform: "gba", rom: `${stem}.gba`, symbols: symbols.byName.size, log: logs.filter(Boolean).join("\n") };
  }
  throw new Error("Give a Game Boy assembly source (.asm) or a GBA C source (.c).");
}

// ---------------------------------------------------------------------------------------------------------------
// Views and profiles
// ---------------------------------------------------------------------------------------------------------------

export interface ConsoleViews {
  state: ConsoleVideoState;
  palettes: PaletteView[];
  sprites: SpriteView[];
  tiles: { nonBlank: number[]; count: number };
  background: { mapBase: number; tilesUsed: number[] } | null;
  /** PNG pictures, enlarged for reading. */
  images: { tiles: Buffer; sprites: Buffer; palettes: Buffer; background: Buffer | null };
}

const png = (image: ViewImage, factor: number) => encodeRgbaPng(scaleImage(image, factor));

/** Reads video memory from the stopped machine and decodes the tile, background, sprite and palette views. */
export async function captureViews(session: EmulatorSession): Promise<ConsoleViews> {
  if (session.info.platform === "gb") {
    const memory = { vram: await session.read(0x8000, 0x2000), oam: await session.read(0xfe00, 0xa0), io: await session.read(0xff40, 12) };
    const tiles = gbTileSheet(memory);
    const background = gbBackground(memory);
    const sprites = gbSprites(memory);
    const palettes = gbPalettes(memory);
    return {
      state: gbVideoState(memory),
      palettes,
      sprites: sprites.sprites,
      tiles: { nonBlank: tiles.nonBlank, count: tiles.tiles },
      background: { mapBase: background.mapBase, tilesUsed: background.tilesUsed },
      images: { tiles: png(tiles.image, 3), sprites: png(sprites.image, 4), palettes: png(paletteImage(palettes, 16), 2), background: png(background.image, 2) },
    };
  }
  const memory = {
    palette: await session.read(0x05000000, 0x400),
    vram: await session.read(0x06000000, 0x18000),
    oam: await session.read(0x07000000, 0x400),
    io: await session.read(0x04000000, 16),
  };
  const state = gbaVideoState(memory);
  const tiles = gbaTileSheet(memory, (state.registers.DISPCNT! & 7) >= 3 ? 4 : ((state.registers.BG0CNT! >> 2) & 3));
  const sprites = gbaSprites(memory);
  const palettes = gbaPalettes(memory);
  return {
    state,
    palettes,
    sprites: sprites.sprites,
    tiles: { nonBlank: tiles.nonBlank, count: tiles.tiles },
    background: null,
    images: { tiles: png(tiles.image, 2), sprites: png(sprites.image, 1), palettes: png(paletteImage(palettes, 12), 2), background: null },
  };
}

/** The current picture as a PNG (the Game Boy picture is cut out of libmgba's bordered frame). */
export async function captureScreenshot(session: EmulatorSession, scratchDir: string): Promise<{ png: Buffer; width: number; height: number; darkPixels: number; distinctColours: number }> {
  await mkdir(scratchDir, { recursive: true });
  const path = join(scratchDir, `shot-${process.pid}-${Date.now()}.ppm`);
  await session.command(`shot ${path}`);
  const ppm = await readFile(path);
  await rm(path, { force: true });
  const header = /^P6\n(\d+) (\d+)\n255\n/u.exec(ppm.subarray(0, 32).toString("latin1"));
  if (!header) throw new Error("The emulator wrote an unreadable picture.");
  const fullWidth = Number(header[1]);
  const body = ppm.subarray(header[0].length);
  const width = session.info.platform === "gb" ? 160 : fullWidth;
  const height = session.info.platform === "gb" ? 144 : Number(header[2]);
  const data = new Uint8Array(width * height * 4);
  const colours = new Set<number>();
  let dark = 0;
  for (let y = 0; y < height; y += 1) {
    for (let x = 0; x < width; x += 1) {
      const from = (y * fullWidth + x) * 3;
      const [r, g, b] = [body[from]!, body[from + 1]!, body[from + 2]!];
      data.set([r, g, b, 255], (y * width + x) * 4);
      colours.add((r << 16) | (g << 8) | b);
      if (r + g + b < 384) dark += 1;
    }
  }
  return { png: encodeRgbaPng(scaleImage({ width, height, data }, 2)), width, height, darkPixels: dark, distinctColours: colours.size };
}

export interface CycleProfile {
  frameCycles: number;
  frames: { frame: number; total: number; active: number; span?: number; entries?: number; open?: boolean }[];
  meanActive: number;
  maxActive: number;
  meanSpan?: number;
  maxSpan?: number;
  /** Share of the frame the CPU spent executing instead of halted, 0-100. */
  meanLoadPercent: number;
  /** Frames in which the CPU never idled: the frame's work did not fit, or the program busy-waits. */
  saturatedFrames: number;
}

/** Counts CPU cycles per video frame by single-stepping; `span` measures the code between two addresses. */
export async function profileCycles(session: EmulatorSession, frames: number, span?: { start: number; end: number }): Promise<CycleProfile> {
  const reply = (await session.command(span ? `cycles ${frames} ${span.start} ${span.end}` : `cycles ${frames}`)) as unknown as Omit<CycleProfile, "meanLoadPercent" | "saturatedFrames">;
  return {
    ...reply,
    meanLoadPercent: Math.round((reply.meanActive / reply.frameCycles) * 1000) / 10,
    saturatedFrames: reply.frames.filter((frame) => frame.active >= frame.total * 0.995).length,
  };
}

export async function fileStamp(path: string): Promise<string> {
  const info = await stat(path);
  return `${info.size}:${info.mtimeMs}`;
}
