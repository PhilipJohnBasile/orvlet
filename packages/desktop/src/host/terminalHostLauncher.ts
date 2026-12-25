/**
 * Where the desktop's terminal host lives and how the Local Host starts it
 * (specs/persistent-terminals.md). The host script is bundled next to this Host as
 * `out/host/terminalHost.js` and runs in Electron's Node mode.
 */
import { existsSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { getOrvletDataRootDir } from "@orvlet/services/paths";
import type { PersistentTerminalHostConfig } from "@orvlet/services/terminal/terminalService";
import { resolveTerminalHostDir } from "@orvlet/services/terminal-host";

export function resolveDesktopTerminalHostConfig(): PersistentTerminalHostConfig | undefined {
  const script = join(dirname(fileURLToPath(import.meta.url)), "terminalHost.js");
  if (!existsSync(script)) return undefined;
  return {
    dir: resolveTerminalHostDir(getOrvletDataRootDir()),
    launcher: {
      command: process.execPath,
      args: [script, "--orvlet-terminal-host"],
      env: { ELECTRON_RUN_AS_NODE: "1" },
    },
  };
}
