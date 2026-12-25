// Point at a screen region as visual context (specs/appshots.md, "Capture a screen region", row 1844).
// The composer asks Main to run macOS's own region selection (`screencapture -i -s`): the user drags a
// rectangle, the PNG is read back and handed to the composer as an attachment. Nothing is captured
// without that gesture, nothing is kept on disk afterwards, and a cancelled selection attaches nothing.
import { spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { screenRegionFileName, type ScreenRegionResult } from "@orvlet/shared";

export const SCREENCAPTURE_PATH = "/usr/sbin/screencapture";
/** The selection waits for the user; this only bounds a forgotten one. */
export const SCREEN_REGION_TIMEOUT_MS = 120_000;
export const SCREEN_REGION_MAX_BYTES = 20 * 1024 * 1024;

export interface ScreenRegionRunner {
  /** Runs the command; resolves with its exit code, or rejects on spawn failure or timeout. */
  run(command: string, args: string[], options: { timeoutMs: number }): Promise<{ code: number | null }>;
}

export interface ScreenRegionDeps {
  platform: NodeJS.Platform;
  /** Screen Recording status without prompting (`systemPreferences.getMediaAccessStatus("screen")`). */
  screenAccessStatus(): string;
  runner: ScreenRegionRunner;
  tempRoot?: string;
  now?(): number;
}

/** One selection at a time; a second request while one is open is refused. */
export function createScreenRegionCapture(deps: ScreenRegionDeps): () => Promise<ScreenRegionResult> {
  const now = deps.now ?? Date.now;
  let busy = false;
  return async () => {
    if (deps.platform !== "darwin") return { ok: false, code: "not_supported" };
    // Status only: never askForMediaAccess, which would show the prompt.
    if (deps.screenAccessStatus() !== "granted") return { ok: false, code: "screen_recording_permission_missing" };
    if (busy) return { ok: false, code: "busy" };
    busy = true;
    let dir: string | null = null;
    try {
      dir = await mkdtemp(join(deps.tempRoot ?? tmpdir(), "orvlet-region-"));
      const file = join(dir, "region.png");
      // -i interactive, -s selection only (no window mode), -x no sound, -t png.
      let exit: { code: number | null };
      try {
        exit = await deps.runner.run(SCREENCAPTURE_PATH, ["-i", "-s", "-x", "-t", "png", file], {
          timeoutMs: SCREEN_REGION_TIMEOUT_MS,
        });
      } catch {
        return { ok: false, code: "capture_failed" };
      }
      // Esc or a click without dragging leaves no file: the user cancelled.
      const info = await stat(file).catch(() => null);
      if (!info || info.size === 0) return exit.code === 0 || exit.code === 1 ? { ok: false, code: "cancelled" } : { ok: false, code: "capture_failed" };
      if (info.size > SCREEN_REGION_MAX_BYTES) return { ok: false, code: "too_large" };
      const data = (await readFile(file)).toString("base64");
      const capturedAt = now();
      return { ok: true, mimeType: "image/png", data, capturedAt, fileName: screenRegionFileName(new Date(capturedAt)) };
    } finally {
      busy = false;
      if (dir) await rm(dir, { recursive: true, force: true }).catch(() => undefined);
    }
  };
}

/** The real runner: a child process with a time limit; no shell, fixed arguments. */
export const nodeScreenRegionRunner: ScreenRegionRunner = {
  run: (command, args, options) =>
    new Promise((resolve, reject) => {
      const child = spawn(command, args, { stdio: "ignore" });
      const timer = setTimeout(() => {
        child.kill("SIGTERM");
        reject(new Error("screen region selection timed out"));
      }, options.timeoutMs);
      timer.unref?.();
      child.once("error", (error) => {
        clearTimeout(timer);
        reject(error);
      });
      child.once("exit", (code) => {
        clearTimeout(timer);
        resolve({ code });
      });
    }),
};
