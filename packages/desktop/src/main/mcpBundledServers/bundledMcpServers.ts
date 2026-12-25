// MCP servers that ship inside the app (specs/media-edit-mcp.md, "Built-in entry"). Main only lists
// them with resolved paths; Settings → MCP opens a prefilled form and the user saves it. Nothing is
// started, enabled or saved here, and nothing touches the network.
import { join } from "node:path";
import type { BundledMcpServer } from "@orvlet/shared/mcp-bundled-servers";

export const MEDIA_EDIT_SERVER_ID = "orvlet-media-edit";
export const GAME_TOOLS_SERVER_ID = "orvlet-game-tools";

export interface BundledMcpServerOptions {
  /** Folder that holds `media-mcp/server.mjs` and `game-tools-mcp/server.mjs`: process.resourcesPath when packaged, else packages/desktop/resources. */
  resourcesDir: string;
  /** This executable; it runs the script in Node mode, so no separate Node install is needed. */
  execPath: string;
  fileExists: (path: string) => Promise<boolean>;
}

export async function listBundledMcpServers(options: BundledMcpServerOptions): Promise<BundledMcpServer[]> {
  const servers: BundledMcpServer[] = [];
  const mediaScript = join(options.resourcesDir, "media-mcp", "server.mjs");
  if (await options.fileExists(mediaScript)) {
    servers.push({
      id: MEDIA_EDIT_SERVER_ID,
      title: "Media editing (ffmpeg)",
      description:
        "Trim, join, resize, transcode, normalize loudness and extract audio with your own ffmpeg. Every result is probed with ffprobe before it reports success. Local only; no network.",
      command: options.execPath,
      args: [mediaScript],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      requires: ["ffmpeg", "ffprobe"],
    });
  }
  // Game tools (specs/game-engine-mode.md, "Game tools for the agent"): emulator debugger and native engine tools.
  const gameScript = join(options.resourcesDir, "game-tools-mcp", "server.mjs");
  if (await options.fileExists(gameScript)) {
    servers.push({
      id: GAME_TOOLS_SERVER_ID,
      title: "Game tools (emulator debugger and native engines)",
      description:
        "Lets the agent build a game's ROM or native engine, set breakpoints, read memory, see the tile, sprite and palette views and count CPU cycles per frame. It works only inside the task's project folder with your own compilers and libmgba. Local only; no network.",
      command: options.execPath,
      args: [gameScript],
      env: { ELECTRON_RUN_AS_NODE: "1" },
      requires: ["clang", "libmgba (brew install mgba)", "rgbds", "arm-none-eabi-gcc"],
    });
  }
  return servers;
}
