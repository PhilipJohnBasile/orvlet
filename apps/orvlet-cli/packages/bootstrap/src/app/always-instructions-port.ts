// Instructions applied every turn (specs/personalization.md): the agent reads `~/.orvlet/always-instructions.md`
// and the project's `.orvlet/always-instructions.md` on its own host at the start of every user turn.
// The project file counts only when folder trust allows automation for the folder, like project hooks.
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import {
  ALWAYS_INSTRUCTIONS_PROJECT_PATH_SEGMENTS,
  ALWAYS_INSTRUCTIONS_READ_MAX_BYTES,
  ALWAYS_INSTRUCTIONS_USER_PATH_SEGMENTS,
  composeAlwaysInstructionsReminder,
  normalizeAlwaysInstructionsText,
} from "@orvlet/shared/always-instructions";
import { folderTrustKey, isFolderTrustedForAutomation } from "@orvlet/shared/folder-trust";
import type { AlwaysInstructionsPort } from "@orvlet/core";
import { loadFolderTrustSnapshot, resolveFolderTrustFilePath } from "./folder-trust-hook-policy.js";

/** Reads at most the first 64 KiB of a regular file; undefined when it is missing or unreadable. */
async function readCapped(path: string): Promise<string | undefined> {
  const handle = await open(path, "r").catch(() => null);
  if (!handle) return undefined;
  try {
    const info = await handle.stat();
    if (!info.isFile()) return undefined;
    const buffer = Buffer.alloc(Math.min(info.size, ALWAYS_INSTRUCTIONS_READ_MAX_BYTES));
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return buffer.subarray(0, bytesRead).toString("utf8");
  } catch {
    return undefined;
  } finally {
    await handle.close().catch(() => undefined);
  }
}

export function createAlwaysInstructionsPort(options: { env?: NodeJS.ProcessEnv } = {}): AlwaysInstructionsPort {
  const env = options.env ?? process.env;
  return {
    async read({ workspaceRoot, workspaceIdentity }) {
      const home = env.HOME?.trim() || homedir();
      const [user, projectText] = await Promise.all([
        readCapped(join(home, ...ALWAYS_INSTRUCTIONS_USER_PATH_SEGMENTS)),
        readCapped(join(workspaceRoot, ...ALWAYS_INSTRUCTIONS_PROJECT_PATH_SEGMENTS)),
      ]);
      let project: string | undefined;
      if (normalizeAlwaysInstructionsText(projectText)) {
        const snapshot = await loadFolderTrustSnapshot(resolveFolderTrustFilePath(env));
        const key = folderTrustKey({ workspacePath: workspaceRoot, workspaceIdentity });
        if (isFolderTrustedForAutomation({ file: snapshot.file, readError: snapshot.readError, key })) {
          project = projectText;
        }
      }
      return composeAlwaysInstructionsReminder({ user, project });
    },
  };
}
