// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// One bounded emulator debugger capture for the Local Host (specs/game-engine-mode.md, "Emulator
// debugger tools", row 2880): build the project's console source, run it briefly in the user's
// libmgba and decode the tile, background, sprite and palette views plus per-frame cycle counts.
// The interactive surface (breakpoints, stepping, watches) is the bundled agent tools server; this
// capture is the read-only projection the design canvas shows. Both call the same session and
// decoders in ./consoleDebugger.js and ./consoleViews.js — there is no second implementation.
import { join, relative } from "node:path";
import type { GameDebuggerView } from "@orvlet/shared/game-engine-mode";
import {
  EmulatorSession,
  buildDebugRom,
  captureScreenshot,
  captureViews,
  ensureDebugHarness,
  profileCycles,
} from "./consoleDebugger.js";
import { resolveInside, type GameToolsContext } from "./emulatorTools.js";

const toHex = (rgb: readonly number[]): string =>
  `#${rgb.map((value) => value.toString(16).padStart(2, "0")).join("")}`;

/**
 * Builds `source` (project-relative `.asm` or `.c`), runs `frames` video frames and returns the
 * decoded views. The session is closed before returning, whatever happens: the Host keeps no
 * debugger state for a capture. Throws with the missing install named when a toolchain is absent.
 */
export async function runDebuggerCapture(params: {
  /** Real path of the game project folder; the source and build stay inside it. */
  root: string;
  source: string;
  frames: number;
  /** Where the compiled harness is cached (per-Host scratch). */
  cacheDir: string;
  env: NodeJS.ProcessEnv;
}): Promise<GameDebuggerView> {
  const context: GameToolsContext = { root: params.root, cacheDir: params.cacheDir, env: params.env };
  const source = await resolveInside(context, params.source);
  const built = await buildDebugRom({ source, outDir: join(params.root, "console", "build") });
  const harness = await ensureDebugHarness(params.cacheDir, params.env);
  const session = await EmulatorSession.open(harness, built.rom);
  try {
    const run = await session.command(`frames ${params.frames}`);
    const views = await captureViews(session);
    const shot = await captureScreenshot(session, join(params.root, "console", "build", "debugger"));
    // Cycles are counted by single-stepping the next frames of the same running game.
    const profile = await profileCycles(session, 10);
    const registers: Record<string, number> = {};
    for (const [name, value] of Object.entries(run.registers as Record<string, unknown>)) {
      if (typeof value === "number") registers[name] = value;
    }
    return {
      platform: session.info.platform,
      rom: relative(params.root, built.rom),
      title: session.info.title,
      frame: Number(run.frame),
      cycles: Number(run.cycles),
      displayOn: views.state.displayOn,
      spritesOn: views.state.spritesOn,
      backgroundOn: views.state.backgroundOn,
      registers,
      palettes: views.palettes.map((palette) => ({
        name: palette.name,
        source: palette.source,
        colours: palette.colours.map((colour) => toHex(colour.rgb)),
      })),
      sprites: views.sprites
        .filter((sprite) => sprite.onScreen || sprite.opaquePixels > 0)
        .slice(0, 64)
        .map((sprite) => ({
          index: sprite.index,
          x: sprite.x,
          y: sprite.y,
          width: sprite.width,
          height: sprite.height,
          tile: sprite.tile,
          palette: sprite.palette,
          onScreen: sprite.onScreen,
          opaquePixels: sprite.opaquePixels,
          colours: sprite.colours,
        })),
      tilesWithPixels: views.tiles.nonBlank.length,
      tilesTotal: views.tiles.count,
      cyclesPerFrame: {
        frameBudget: profile.frameCycles,
        meanActive: profile.meanActive,
        maxActive: profile.maxActive,
        meanLoadPercent: profile.meanLoadPercent,
        saturatedFrames: profile.saturatedFrames,
        framesMeasured: profile.frames.length,
      },
      images: {
        screenPngBase64: shot.png.toString("base64"),
        tilesPngBase64: views.images.tiles.toString("base64"),
        spritesPngBase64: views.images.sprites.toString("base64"),
        palettesPngBase64: views.images.palettes.toString("base64"),
        backgroundPngBase64: views.images.background?.toString("base64") ?? null,
      },
    };
  } finally {
    await session.close();
  }
}
