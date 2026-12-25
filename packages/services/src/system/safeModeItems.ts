// The configured MCP servers and hooks a safe-mode run skips, for the banner (specs/safe-mode.md,
// "Banner"). Reads the user's `~/.orvlet/cli/config.json` and the project's `.orvlet/config.json`
// (the files the agent reads, at most 1 MiB each); writes nothing. A missing or unreadable file
// contributes nothing.
import { open } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import { safeModeItemsOfConfig, type SafeModeConfiguredItems } from "@orvlet/shared/safe-mode";

const MAX_BYTES = 1024 * 1024;

async function readJson(path: string): Promise<unknown> {
  let handle;
  try {
    handle = await open(path, "r");
  } catch {
    return undefined;
  }
  try {
    const buffer = Buffer.alloc(MAX_BYTES);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch {
    return undefined;
  } finally {
    await handle.close();
  }
}

export async function listSafeModeConfiguredItems(input: {
  env: NodeJS.ProcessEnv;
  workspacePath?: string;
}): Promise<SafeModeConfiguredItems> {
  const home = input.env.HOME?.trim() || homedir();
  const user = safeModeItemsOfConfig(await readJson(join(home, ".orvlet", "cli", "config.json")), "user");
  const project = input.workspacePath
    ? safeModeItemsOfConfig(await readJson(join(input.workspacePath, ".orvlet", "config.json")), "project")
    : { mcpServers: [], hooks: [] };
  return { mcpServers: [...user.mcpServers, ...project.mcpServers], hooks: [...user.hooks, ...project.hooks] };
}
