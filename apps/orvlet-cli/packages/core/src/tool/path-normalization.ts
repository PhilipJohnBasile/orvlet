// ============================================================
// Tool Path Normalization Helpers
// ============================================================

import path, { normalize } from "node:path";
import { platform as currentPlatform } from "node:process";

export type ToolPathPlatform = NodeJS.Platform;
export type ToolPathApi = typeof path.posix | typeof path.win32;

// Every supported host (macOS, and Linux for remote workspaces) uses POSIX paths.
export function getToolPathApi(_platform: ToolPathPlatform): ToolPathApi {
  return path.posix;
}

export function normalizeToolPathForComparison(
  filePath: string,
  _platform: ToolPathPlatform = currentPlatform,
): string {
  return normalize(filePath).normalize("NFC");
}
