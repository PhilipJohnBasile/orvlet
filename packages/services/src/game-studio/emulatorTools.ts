// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Emulator debugger tools for the agent (specs/game-engine-mode.md, "Emulator debugger tools", row 2880): build a
// debuggable ROM, set breakpoints and watchpoints, run, step, read and write memory, see the decoded tile, background,
// sprite and palette views, and count CPU cycles per frame. Every path stays inside the workspace the server serves.
import { mkdir, realpath, writeFile } from "node:fs/promises";
import { dirname, isAbsolute, join, relative, resolve } from "node:path";
import {
  EmulatorSession,
  buildDebugRom,
  captureScreenshot,
  captureViews,
  ensureDebugHarness,
  fileStamp,
  formatAddress,
  loadSymbols,
  nearestSymbol,
  profileCycles,
  resolveAddress,
  type EmulatorReply,
  type SymbolTable,
} from "./consoleDebugger.js";
import { numberArg, textArg, type GameTool } from "./mcpStdioServer.js";

export interface GameToolsContext {
  /** The real path of the workspace this server may read and write. */
  root: string;
  /** Where the compiled debugger harness is cached. */
  cacheDir: string;
  env: NodeJS.ProcessEnv;
}

/** The workspace root with symlinks resolved (macOS /tmp and /var are links); tool results are relative to this. */
export async function realRoot(context: GameToolsContext): Promise<string> {
  return realpath(context.root).catch(() => context.root);
}

/** Resolves a path given by the agent and refuses anything outside the workspace (symlinks included). */
export async function resolveInside(context: GameToolsContext, path: string, kind: "existing" | "new" = "existing"): Promise<string> {
  // Both sides go through realpath: on macOS the workspace itself may sit behind a symlink
  // (/tmp, /var), and comparing a resolved path against an unresolved root refuses real files.
  const root = await realRoot(context);
  const candidate = isAbsolute(path) ? resolve(path) : resolve(root, path);
  const anchor = kind === "existing" ? await realpath(candidate).catch(() => null) : await realpath(dirname(candidate)).then((parent) => join(parent, candidate.slice(dirname(candidate).length + 1)), () => null);
  if (!anchor) throw new Error(kind === "existing" ? `No such file: ${path}` : `The folder for ${path} does not exist.`);
  const inside = relative(root, anchor);
  if (inside.startsWith("..") || isAbsolute(inside)) throw new Error(`${path} is outside the project folder ${context.root}.`);
  return anchor;
}

const KEY_BITS: Record<string, number> = { a: 0, b: 1, select: 2, start: 3, right: 4, left: 5, up: 6, down: 7, r: 8, l: 9 };

interface Machine {
  session: EmulatorSession;
  stamp: string;
  symbols: SymbolTable;
  breakpoints: Map<string, number>;
  watchpoints: Map<string, number>;
}

export function createEmulatorTools(context: GameToolsContext): { tools: GameTool[]; close(): Promise<void> } {
  const machines = new Map<string, Machine>();

  const viewPath = (rom: string, view: string): string => join(dirname(rom), "debugger", `${view}.png`);

  const saveView = async (rom: string, view: string, png: Buffer): Promise<void> => {
    const folder = join(dirname(rom), "debugger");
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, `${view}.png`), png);
  };

  const machineFor = async (args: Record<string, unknown>): Promise<{ machine: Machine; rom: string; note: string }> => {
    const rom = await resolveInside(context, textArg(args, "rom"));
    const stamp = await fileStamp(rom);
    const current = machines.get(rom);
    if (current && current.stamp === stamp) return { machine: current, rom, note: "" };
    const carried = current ? [...current.breakpoints.keys()] : [];
    await current?.session.close();
    const harness = await ensureDebugHarness(context.cacheDir, context.env);
    const session = await EmulatorSession.open(harness, rom);
    const machine: Machine = { session, stamp, symbols: await loadSymbols(rom), breakpoints: new Map(), watchpoints: new Map() };
    machines.set(rom, machine);
    // A rebuilt ROM moves code, so breakpoints given by name are resolved again; ones that no longer resolve are dropped.
    const dropped: string[] = [];
    for (const spec of carried) {
      try {
        const address = resolveAddress(spec, machine.symbols);
        await session.command(`break ${address}`);
        machine.breakpoints.set(spec, address);
      } catch {
        dropped.push(spec);
      }
    }
    const note = current ? `The ROM file changed, so the machine was restarted from power-on${carried.length ? ` (breakpoints kept: ${[...machine.breakpoints.keys()].join(", ") || "none"}${dropped.length ? `; dropped: ${dropped.join(", ")}` : ""})` : ""}.\n` : "";
    return { machine, rom, note };
  };

  const where = (machine: Machine, address: number) => {
    const symbol = nearestSymbol(address, machine.symbols);
    return `${formatAddress(address, machine.session.info.platform)}${symbol ? ` (${symbol})` : ""}`;
  };

  const registersText = (machine: Machine, reply: EmulatorReply): string => {
    const registers = reply.registers as Record<string, number | boolean>;
    const pc = Number(registers.pc);
    const rest = Object.entries(registers)
      .filter(([name]) => name !== "pc")
      .map(([name, value]) => `${name}=${typeof value === "number" ? `0x${value.toString(16)}` : value}`)
      .join(" ");
    return `pc=${where(machine, pc)} ${rest}\nframe ${String(reply.frame)}, ${String(reply.cycles)} cycles since power-on${reply.halted ? ", CPU halted (waiting for an interrupt)" : ""}`;
  };

  const keysMask = (value: unknown): number => {
    if (!Array.isArray(value)) return 0;
    let mask = 0;
    for (const key of value) {
      const bit = KEY_BITS[String(key).toLowerCase()];
      if (bit === undefined) throw new Error(`Unknown button "${String(key)}". Buttons: ${Object.keys(KEY_BITS).join(", ")}.`);
      mask |= 1 << bit;
    }
    return mask;
  };

  const romProperty = { rom: { type: "string", description: "Path of the ROM (.gb or .gba) inside the project, as returned by emulator_build_rom." } };
  const at = { type: "string", description: "A symbol name from the build (for example main_loop) or an address such as 0x0150 or $C000." };

  const tools: GameTool[] = [
    {
      name: "emulator_build_rom",
      description:
        "Assemble a Game Boy source (.asm, RGBDS) or compile a GBA source (.c, arm-none-eabi-gcc) into a ROM with a symbol file, in a build folder beside the source. Run this after every source edit. Returns the ROM path to give the other emulator tools, or the assembler errors.",
      inputSchema: { type: "object", properties: { source: { type: "string", description: "Path of the source file inside the project." } }, required: ["source"] },
      async run(args) {
        const source = await resolveInside(context, textArg(args, "source"));
        const built = await buildDebugRom({ source, outDir: join(dirname(source), "build") });
        const rom = relative(await realRoot(context), built.rom);
        return {
          text: `Built ${rom} (${built.platform === "gb" ? "Game Boy" : "Game Boy Advance"}), ${built.symbols} symbols.${built.log ? `\n${built.log}` : ""}`,
          structured: { rom, platform: built.platform, symbols: built.symbols },
        };
      },
    },
    {
      name: "emulator_run",
      description:
        "Run the ROM for a number of video frames at full speed (breakpoints are ignored) with optional buttons held, then report where the CPU is and what the screen shows. Use reset=true to start again from power-on.",
      inputSchema: {
        type: "object",
        properties: {
          ...romProperty,
          frames: { type: "integer", description: "Frames to run (default 60 = one second)." },
          keys: { type: "array", items: { type: "string" }, description: "Buttons held while running: a, b, select, start, right, left, up, down, r, l." },
          reset: { type: "boolean", description: "Power-cycle the machine first." },
        },
        required: ["rom"],
      },
      async run(args) {
        const { machine, rom, note } = await machineFor(args);
        if (args.reset === true) await machine.session.command("reset");
        await machine.session.command(`keys ${keysMask(args.keys)}`);
        const reply = await machine.session.command(`frames ${numberArg(args, "frames", 60, 1, 36_000)}`);
        await machine.session.command("keys 0");
        const shot = await captureScreenshot(machine.session, join(dirname(rom), "debugger"));
        await saveView(rom, "screen", shot.png);
        return {
          text: `${note}${registersText(machine, reply)}\nScreen ${shot.width}x${shot.height}: ${shot.distinctColours} distinct colours, ${shot.darkPixels} dark pixels. Picture saved to ${viewPath(rom, "screen")}.`,
          images: [shot.png],
          structured: { frame: reply.frame, registers: reply.registers, screen: { distinctColours: shot.distinctColours, darkPixels: shot.darkPixels } },
        };
      },
    },
    {
      name: "emulator_breakpoint",
      description: "Add, remove, clear or list execution breakpoints. A breakpoint stops emulator_continue just before the instruction at that address runs.",
      inputSchema: { type: "object", properties: { ...romProperty, action: { type: "string", enum: ["add", "remove", "clear", "list"] }, at }, required: ["rom", "action"] },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const action = textArg(args, "action");
        if (action === "add") {
          const spec = textArg(args, "at");
          const address = resolveAddress(spec, machine.symbols);
          await machine.session.command(`break ${address}`);
          machine.breakpoints.set(spec, address);
        } else if (action === "remove") {
          const spec = textArg(args, "at");
          const address = machine.breakpoints.get(spec) ?? resolveAddress(spec, machine.symbols);
          await machine.session.command(`unbreak ${address}`);
          for (const [name, value] of machine.breakpoints) if (value === address) machine.breakpoints.delete(name);
        } else if (action === "clear") {
          for (const address of machine.breakpoints.values()) await machine.session.command(`unbreak ${address}`);
          machine.breakpoints.clear();
        } else if (action !== "list") throw new Error("action is add, remove, clear or list.");
        const list = [...machine.breakpoints].map(([name, address]) => `${name} at ${where(machine, address)}`);
        return { text: `${note}Breakpoints: ${list.length ? list.join("; ") : "none"}.`, structured: { breakpoints: Object.fromEntries(machine.breakpoints) } };
      },
    },
    {
      name: "emulator_watch",
      description: "Add or remove a write watchpoint: emulator_continue stops right after the instruction that changes any byte in the range (at most 16 bytes).",
      inputSchema: { type: "object", properties: { ...romProperty, action: { type: "string", enum: ["add", "remove"] }, at, length: { type: "integer", description: "Bytes to watch (1-16, default 1)." } }, required: ["rom", "action", "at"] },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const spec = textArg(args, "at");
        const address = resolveAddress(spec, machine.symbols);
        if (textArg(args, "action") === "add") {
          await machine.session.command(`watch ${address} ${numberArg(args, "length", 1, 1, 16)}`);
          machine.watchpoints.set(spec, address);
        } else {
          await machine.session.command(`unwatch ${address}`);
          machine.watchpoints.delete(spec);
        }
        return { text: `${note}Watchpoints: ${[...machine.watchpoints].map(([name, value]) => `${name} at ${where(machine, value)}`).join("; ") || "none"}.` };
      },
    },
    {
      name: "emulator_continue",
      description: "Run instruction by instruction until a breakpoint or watchpoint stops the CPU, or maxFrames video frames pass. Reports why it stopped, the registers and the symbol the CPU is in.",
      inputSchema: { type: "object", properties: { ...romProperty, maxFrames: { type: "integer", description: "Give up after this many frames (default 120)." } }, required: ["rom"] },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const reply = await machine.session.command(`cont ${numberArg(args, "maxFrames", 120, 1, 3600)}`);
        const watch = reply.watch as { address: number; before: number; after: number } | undefined;
        const reason =
          reply.stopped === "breakpoint"
            ? "Stopped at a breakpoint."
            : reply.stopped === "watchpoint" && watch
              ? `Stopped at a watchpoint: ${where(machine, watch.address)} changed from 0x${watch.before.toString(16)} to 0x${watch.after.toString(16)}.`
              : `No breakpoint or watchpoint was reached in ${numberArg(args, "maxFrames", 120, 1, 3600)} frames.`;
        return { text: `${note}${reason}\n${registersText(machine, reply)}\nRan ${String(reply.steps)} instructions, ${String(reply.cyclesRun)} cycles.`, structured: { stopped: reply.stopped, registers: reply.registers, cyclesRun: reply.cyclesRun, ...(watch ? { watch } : {}) } };
      },
    },
    {
      name: "emulator_step",
      description: "Execute a number of CPU instructions (default 1) and report the registers.",
      inputSchema: { type: "object", properties: { ...romProperty, count: { type: "integer" } }, required: ["rom"] },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const reply = await machine.session.command(`step ${numberArg(args, "count", 1, 1, 1_000_000)}`);
        return { text: `${note}${registersText(machine, reply)}\n${String(reply.cyclesRun)} cycles.`, structured: { registers: reply.registers, cyclesRun: reply.cyclesRun } };
      },
    },
    {
      name: "emulator_read_memory",
      description: "Read bytes from the emulated bus at a symbol or address: work RAM, video RAM, sprite attribute memory, palette RAM and I/O registers are all readable. Returns a hex dump.",
      inputSchema: { type: "object", properties: { ...romProperty, at, length: { type: "integer", description: "Bytes to read (default 16, at most 4096)." } }, required: ["rom", "at"] },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const address = resolveAddress(textArg(args, "at"), machine.symbols);
        const bytes = await machine.session.read(address, numberArg(args, "length", 16, 1, 4096));
        const rows: string[] = [];
        for (let offset = 0; offset < bytes.length; offset += 16) {
          rows.push(`${formatAddress(address + offset, machine.session.info.platform)}: ${[...bytes.subarray(offset, offset + 16)].map((byte) => byte.toString(16).padStart(2, "0")).join(" ")}`);
        }
        return { text: `${note}${where(machine, address)}, ${bytes.length} bytes:\n${rows.join("\n")}`, structured: { address, hex: Buffer.from(bytes).toString("hex") } };
      },
    },
    {
      name: "emulator_write_memory",
      description: "Write bytes (hex, for example \"e4\" or \"01ff\") to the emulated bus, to test a fix before changing the source. The change lasts until the machine restarts.",
      inputSchema: { type: "object", properties: { ...romProperty, at, hex: { type: "string" } }, required: ["rom", "at", "hex"] },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const address = resolveAddress(textArg(args, "at"), machine.symbols);
        const hex = textArg(args, "hex").replace(/^0x/iu, "").replace(/\s+/gu, "");
        if (!/^([0-9a-f]{2}){1,256}$/iu.test(hex)) throw new Error("hex is 1 to 256 bytes written as pairs of hex digits.");
        const reply = await machine.session.command(`write ${address} ${hex}`);
        return { text: `${note}Wrote ${String(reply.written)} bytes at ${where(machine, address)}.` };
      },
    },
    {
      name: "emulator_view",
      description:
        "Decode video memory of the stopped machine into a view: \"sprites\" (every sprite's position, tile, palette, whether the hardware draws it and which colours it shows), \"palettes\" (each palette's colours), \"tiles\" (the tile sheet in video RAM), \"background\" (the tile map) or \"screen\" (the picture). Returns the facts as text plus a PNG saved in the project.",
      inputSchema: { type: "object", properties: { ...romProperty, view: { type: "string", enum: ["sprites", "palettes", "tiles", "background", "screen"] } }, required: ["rom", "view"] },
      async run(args) {
        const { machine, rom, note } = await machineFor(args);
        const view = textArg(args, "view");
        if (view === "screen") {
          const shot = await captureScreenshot(machine.session, join(dirname(rom), "debugger"));
          await saveView(rom, "screen", shot.png);
          return { text: `${note}Screen ${shot.width}x${shot.height}: ${shot.distinctColours} distinct colours, ${shot.darkPixels} dark pixels. Saved to ${viewPath(rom, "screen")}.`, images: [shot.png], structured: { width: shot.width, height: shot.height, distinctColours: shot.distinctColours, darkPixels: shot.darkPixels } };
        }
        const views = await captureViews(machine.session);
        const registers = Object.entries(views.state.registers).map(([name, value]) => `${name}=0x${value.toString(16)}`).join(" ");
        const header = `${note}Display ${views.state.displayOn ? "on" : "OFF"}, sprites ${views.state.spritesOn ? "on" : "OFF"}, background ${views.state.backgroundOn ? "on" : "OFF"}. ${registers}`;
        if (view === "palettes") {
          await saveView(rom, "palettes", views.images.palettes);
          const shown = views.palettes.filter((palette) => views.state.platform === "gb" || palette.colours.some((colour) => colour.rgb.some((value) => value !== 0)));
          const lines = shown.map((palette) => `${palette.name} (${palette.source}): ${palette.colours.map((colour) => `${colour.index}=#${colour.rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`).join(" ")}`);
          const same = shown.filter((palette) => new Set(palette.colours.slice(1).map((colour) => colour.rgb.join(","))).size === 1 && palette.colours.length > 2);
          const hint = same.length ? `\nNote: in ${same.map((palette) => palette.name).join(", ")} colours 1-${same[0]!.colours.length - 1} are all the same colour, so anything drawn with it is a flat shape${views.state.platform === "gb" ? " (colour 0 is transparent for sprites)" : ""}.` : "";
          return { text: `${header}\n${lines.join("\n") || "Every palette is black."}${hint}\nSaved to ${viewPath(rom, "palettes")}.`, images: [views.images.palettes], structured: { palettes: shown } };
        }
        if (view === "sprites") {
          await saveView(rom, "sprites", views.images.sprites);
          const used = views.sprites.filter((sprite) => sprite.onScreen || sprite.opaquePixels > 0);
          const lines = used.slice(0, 24).map(
            (sprite) =>
              `#${sprite.index} x=${sprite.x} y=${sprite.y} ${sprite.width}x${sprite.height} tile=${sprite.tile} palette=${sprite.palette} drawn-by-hardware=${sprite.onScreen ? "yes" : "no"} opaque-pixels=${sprite.opaquePixels} colours=${sprite.colours.join(",") || "none"}`,
          );
          const drawn = views.sprites.filter((sprite) => sprite.onScreen && sprite.opaquePixels > 0);
          return {
            text: `${header}\n${views.sprites.length} sprite slots, ${drawn.length} drawn on screen with visible pixels.\n${lines.join("\n") || "No sprite slot is in use."}\nA sprite can only be seen when drawn-by-hardware=yes, opaque-pixels is above 0 and its colours differ from what is behind it.\nSaved to ${viewPath(rom, "sprites")}.`,
            images: [views.images.sprites],
            structured: { sprites: used.slice(0, 64), drawn: drawn.length },
          };
        }
        if (view === "tiles") {
          await saveView(rom, "tiles", views.images.tiles);
          return { text: `${header}\n${views.tiles.nonBlank.length} of ${views.tiles.count} tiles hold pixels: ${views.tiles.nonBlank.slice(0, 64).join(", ") || "none"}.\nSaved to ${viewPath(rom, "tiles")}.`, images: [views.images.tiles], structured: { nonBlank: views.tiles.nonBlank } };
        }
        if (view === "background") {
          if (!views.background || !views.images.background) throw new Error("The background view is available for the Game Boy; use \"tiles\" and \"screen\" on the GBA.");
          await saveView(rom, "background", views.images.background);
          return {
            text: `${header}\nBackground map at $${views.background.mapBase.toString(16)} uses ${views.background.tilesUsed.length} distinct tiles: ${views.background.tilesUsed.slice(0, 48).join(", ")}. The red frame is the visible 160x144 window.\nSaved to ${viewPath(rom, "background")}.`,
            images: [views.images.background],
            structured: { ...views.background },
          };
        }
        throw new Error("view is sprites, palettes, tiles, background or screen.");
      },
    },
    {
      name: "emulator_cycles_per_frame",
      description:
        "Count CPU cycles per video frame by single-stepping: how many cycles the CPU spent executing instead of halted, against the frame budget. Give from and to (symbols or addresses) to also measure the cycles spent between those two points, for example one pass of the main loop or one routine.",
      inputSchema: {
        type: "object",
        properties: { ...romProperty, frames: { type: "integer", description: "Frames to measure (default 10, at most 600)." }, from: { ...at, description: "Start of the measured span (symbol or address)." }, to: { ...at, description: "End of the measured span (symbol or address)." } },
        required: ["rom"],
      },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const frames = numberArg(args, "frames", 10, 1, 600);
        const hasSpan = typeof args.from === "string" && typeof args.to === "string";
        const span = hasSpan ? { start: resolveAddress(textArg(args, "from"), machine.symbols), end: resolveAddress(textArg(args, "to"), machine.symbols) } : undefined;
        const profile = await profileCycles(machine.session, frames, span);
        const lines = [
          `${note}Frame budget: ${profile.frameCycles} cycles (${Math.round((machine.session.info.frequency / profile.frameCycles) * 100) / 100} frames per second).`,
          `CPU executing per frame: mean ${profile.meanActive}, worst ${profile.maxActive} cycles (${profile.meanLoadPercent}% of the frame on average).`,
          profile.saturatedFrames > 0
            ? `In ${profile.saturatedFrames} of ${frames} frames the CPU never idled: the per-frame work does not fit in one frame, or the program waits in a busy loop instead of halting.`
            : "The CPU idled in every frame: the per-frame work fits in the frame.",
        ];
        if (span && profile.meanSpan !== undefined) {
          const entries = profile.frames.reduce((sum, frame) => sum + (frame.entries ?? 0), 0);
          const total = profile.frames.reduce((sum, frame) => sum + (frame.span ?? 0), 0);
          lines.push(
            `Span ${where(machine, span.start)} to ${where(machine, span.end)}: entered ${entries} times in ${frames} frames, ${entries ? Math.round(total / entries) : 0} cycles per pass (${entries ? Math.round((total / entries / profile.frameCycles) * 1000) / 10 : 0}% of a frame), mean ${profile.meanSpan} cycles per frame.`,
          );
          if (entries < frames) lines.push(`The span ran ${entries} times in ${frames} frames, so it runs at ${Math.round((entries / frames) * 100)}% of the frame rate.`);
        }
        return { text: lines.join("\n"), structured: { ...profile, frames: profile.frames.slice(0, 120) } };
      },
    },
    {
      name: "emulator_symbols",
      description: "List the symbols (labels and variables) of the built ROM with their addresses, optionally filtered by a substring.",
      inputSchema: { type: "object", properties: { ...romProperty, filter: { type: "string" } }, required: ["rom"] },
      async run(args) {
        const { machine, note } = await machineFor(args);
        const filter = typeof args.filter === "string" ? args.filter.toLowerCase() : "";
        const found = machine.symbols.byAddress.filter((entry) => entry.name.toLowerCase().includes(filter));
        return { text: `${note}${found.length} symbols${filter ? ` matching "${filter}"` : ""}:\n${found.slice(0, 200).map((entry) => `${formatAddress(entry.address, machine.session.info.platform)} ${entry.name}`).join("\n")}`, structured: { symbols: found.slice(0, 200) } };
      },
    },
  ];

  return {
    tools,
    async close() {
      for (const machine of machines.values()) await machine.session.close();
      machines.clear();
    },
  };
}
