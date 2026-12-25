// The `orvlet` command link (specs/project-theme-cli.md, Settings → About → Command line): a small launcher
// file in a folder on the PATH that runs the command the app itself uses for its agent. Pure Node,
// no Electron. It never overwrites a file it did not write and removes only files that carry its marker.
import { constants } from "node:fs";
import { access, chmod, lstat, readFile, stat, unlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { CLI_LINK_FILE_NAME, CLI_LINK_MARKER, type CliLinkFolder, type CliLinkState } from "@orvlet/shared/cli-link";

export interface CliLauncherCommand {
  command: string;
  args: string[];
  env: Record<string, string>;
}

const shellQuote = (value: string) => `'${value.replaceAll("'", `'\\''`)}'`;

export function buildCliLauncher(launcher: CliLauncherCommand): string {
  const env = Object.entries(launcher.env).map(([name, value]) => `${name}=${shellQuote(value)} `).join("");
  const args = launcher.args.map(shellQuote).join(" ");
  return `#!/bin/sh\n# ${CLI_LINK_MARKER}. Written by Orvlet Settings → About → Command line; remove it there.\n${env}exec ${shellQuote(launcher.command)}${args ? ` ${args}` : ""} "$@"\n`;
}

/** The folders a link can go into: existing, user-writable directories, preferring those on the PATH. */
export async function listCliLinkFolders(input: { pathEnv: string | undefined; home: string }): Promise<CliLinkFolder[]> {
  const onPath = (input.pathEnv ?? "").split(":").filter((entry) => entry.startsWith("/"));
  const common = [join(input.home, ".local", "bin"), join(input.home, "bin"), "/usr/local/bin", "/opt/homebrew/bin"];
  const folders: CliLinkFolder[] = [];
  const seen = new Set<string>();
  for (const candidate of [...onPath, ...common]) {
    const folder = resolve(candidate);
    if (seen.has(folder)) continue;
    seen.add(folder);
    const info = await stat(folder).catch(() => null);
    if (!info?.isDirectory()) continue;
    if (!(await access(folder, constants.W_OK).then(() => true, () => false))) continue;
    folders.push({ folder, onPath: onPath.map((entry) => resolve(entry)).includes(folder), state: await linkState(folder) });
  }
  return folders.slice(0, 32);
}

async function linkState(folder: string): Promise<CliLinkFolder["state"]> {
  const file = join(folder, CLI_LINK_FILE_NAME);
  const info = await lstat(file).catch(() => null);
  if (!info) return "none";
  if (!info.isFile()) return "other";
  const head = await readFile(file, "utf8").then((text) => text.slice(0, 400), () => "");
  return head.includes(CLI_LINK_MARKER) ? "ours" : "other";
}

export async function cliLinkState(input: { pathEnv: string | undefined; home: string; launcher: CliLauncherCommand | null }): Promise<CliLinkState> {
  return {
    available: input.launcher !== null,
    ...(input.launcher === null ? { unavailableReason: "The Orvlet command could not be found in this installation." } : {}),
    folders: await listCliLinkFolders(input),
  };
}

export type CliLinkChange = { ok: true; message: string } | { ok: false; message: string };

/** Writes the launcher with the exclusive flag so an existing file is never replaced. */
export async function installCliLinkFile(folder: string, launcher: CliLauncherCommand): Promise<CliLinkChange> {
  const state = await linkState(folder);
  if (state === "other") return { ok: false, message: `${join(folder, CLI_LINK_FILE_NAME)} already exists and was not written by Orvlet. It was left alone.` };
  if (state === "ours") return { ok: false, message: "The orvlet command is already installed there." };
  const file = join(folder, CLI_LINK_FILE_NAME);
  try {
    await writeFile(file, buildCliLauncher(launcher), { flag: "wx", mode: 0o755 });
    await chmod(file, 0o755);
  } catch (error) {
    return { ok: false, message: `Could not write ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, message: `Installed ${file}.` };
}

export async function removeCliLinkFile(folder: string): Promise<CliLinkChange> {
  const state = await linkState(folder);
  const file = join(folder, CLI_LINK_FILE_NAME);
  if (state === "none") return { ok: false, message: "There is no orvlet command there." };
  if (state === "other") return { ok: false, message: `${file} was not written by Orvlet. It was left alone.` };
  try {
    await unlink(file);
  } catch (error) {
    return { ok: false, message: `Could not remove ${file}: ${error instanceof Error ? error.message : String(error)}` };
  }
  return { ok: true, message: `Removed ${file}.` };
}
