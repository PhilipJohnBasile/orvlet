// Safe mode of the desktop app (specs/safe-mode.md; ledger row 1650). Main owns the switch: the app
// started with `--safe-mode` sets ORVLET_SAFE_MODE=1 before any Host or agent process is spawned, so
// each inherits it and loads no extension, plugin, hook, skill, MCP server or custom instruction.
// The state comes only from this launch's arguments: a normal launch removes an inherited value, so
// Help ▸ Troubleshooting ▸ Restart Normally always leaves safe mode. No setting or file is written.
import { PlatformChannels } from "@orvlet/shared";
import {
  SAFE_MODE_ARG,
  SAFE_MODE_ENV,
  safeModeRelaunchArgs,
  safeModeState,
  type SafeModeState,
} from "@orvlet/shared/safe-mode";

let active: boolean | undefined;

/** Reads this launch's arguments once and sets or clears the environment its child processes inherit. */
export function applyDesktopSafeModeFromArgv(argv: readonly string[] = process.argv): boolean {
  active = argv.includes(SAFE_MODE_ARG);
  if (active) process.env[SAFE_MODE_ENV] = "1";
  else delete process.env[SAFE_MODE_ENV];
  return active;
}

export function isDesktopSafeModeActive(): boolean {
  return active ?? applyDesktopSafeModeFromArgv();
}

export function readDesktopSafeModeState(): SafeModeState {
  return safeModeState(isDesktopSafeModeActive());
}

/** Relaunches with or without the switch; every other argument of this launch is kept. */
export function relaunchDesktopSafeMode(
  enabled: boolean,
  app: { relaunch(options: { args: string[] }): void; exit(code: number): void },
  argv: readonly string[] = process.argv,
): void {
  app.relaunch({ args: safeModeRelaunchArgs(argv.slice(1), enabled) });
  app.exit(0);
}

/** IPlatformService.getSafeModeState for the renderer's banner. */
export function registerDesktopSafeModeIpc(ipcMain: {
  handle(channel: string, listener: () => Promise<SafeModeState>): void;
}): void {
  ipcMain.handle(PlatformChannels.GetSafeModeState, async () => readDesktopSafeModeState());
}
