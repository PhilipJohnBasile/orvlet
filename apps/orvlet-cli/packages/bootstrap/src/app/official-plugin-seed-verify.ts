import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { ORVLET_PLUGIN_ID_ENV_KEY } from "@orvlet/shared";
import {
  hashBytes,
  readSeedFileBytes,
  type OfficialPluginSeedPluginSource,
  type OfficialPluginSeedSource,
} from "./bundled-plugin-seed-source.js";

const PLUGIN_MANIFEST_PATH = ".orvlet-plugin/plugin.json";

/**
 * Whether a seeded official plugin cache still holds exactly the bundled seed
 * (specs/standalone-desktop.md, "The official plugin cache is verified, not trusted by its marker").
 *
 * The seed marker records a hash, but the marker sits in the same directory as the files: anyone who
 * controls the storage root (for example a repository `.env` that moved it, or another local process)
 * can write a matching marker next to their own code, and the cache would run as an official plugin.
 * So every seeded file is re-hashed against the bundle, the manifest is compared with the seed apart
 * from the fields the runtime rewrite owns, and any file the seed does not contain makes the cache stale.
 */
export function isSeededPluginCacheIntact(input: {
  markerFile: string;
  plugin: OfficialPluginSeedPluginSource;
  source: OfficialPluginSeedSource;
  targetRoot: string;
}): boolean {
  const { plugin, source, targetRoot } = input;
  const expectedPaths = new Set(plugin.files.map((file) => file.path));
  const presentPaths = listRegularFiles(targetRoot);
  if (!presentPaths) return false;
  for (const relativePath of presentPaths) {
    if (relativePath !== input.markerFile && !expectedPaths.has(relativePath)) return false;
  }
  for (const file of plugin.files) {
    let bytes: Buffer;
    try {
      bytes = readFileSync(join(targetRoot, ...file.path.split("/")));
    } catch {
      return false;
    }
    if (file.path === PLUGIN_MANIFEST_PATH) {
      if (!manifestMatchesSeed(bytes, readSeedFileBytes(source, plugin, file))) return false;
    } else if (hashBytes(bytes) !== file.sha256) {
      return false;
    }
  }
  return true;
}

/** Relative POSIX paths of all regular files; undefined when a symbolic link or other entry is found. */
function listRegularFiles(root: string): string[] | undefined {
  const files: string[] = [];
  const pending: string[] = [""];
  while (pending.length > 0) {
    const relativeDir = pending.pop()!;
    let entries;
    try {
      entries = readdirSync(join(root, relativeDir), { withFileTypes: true });
    } catch {
      return undefined;
    }
    for (const entry of entries) {
      const relativePath = relativeDir ? `${relativeDir}/${entry.name}` : entry.name;
      if (entry.isDirectory()) pending.push(relativePath);
      // Dirent types come from lstat: a symbolic link is neither a file nor a directory here.
      else if (entry.isFile()) files.push(relativePath);
      else return undefined;
    }
  }
  return files;
}

/**
 * The runtime rewrite (official-plugin-runtime.ts) replaces each MCP server's `command` and `args` and
 * adds `ELECTRON_RUN_AS_NODE` and the plugin id to its `env`; everything else must equal the seed.
 */
function manifestMatchesSeed(cached: Buffer, seed: Buffer): boolean {
  try {
    return (
      canonicalJson(withoutRuntimeFields(JSON.parse(cached.toString("utf8")))) ===
      canonicalJson(withoutRuntimeFields(JSON.parse(seed.toString("utf8"))))
    );
  } catch {
    return false;
  }
}

function withoutRuntimeFields(manifest: unknown): unknown {
  if (!isRecord(manifest) || !isRecord(manifest.mcpServers)) return manifest;
  const mcpServers: Record<string, unknown> = {};
  for (const [name, server] of Object.entries(manifest.mcpServers)) {
    if (!isRecord(server)) {
      mcpServers[name] = server;
      continue;
    }
    const { command: _command, args: _args, env, ...rest } = server;
    const remainingEnv = isRecord(env) ? { ...env } : env;
    if (isRecord(remainingEnv)) {
      delete remainingEnv.ELECTRON_RUN_AS_NODE;
      delete remainingEnv[ORVLET_PLUGIN_ID_ENV_KEY];
    }
    const envIsEmpty =
      remainingEnv === undefined || (isRecord(remainingEnv) && Object.keys(remainingEnv).length === 0);
    mcpServers[name] = envIsEmpty ? rest : { ...rest, env: remainingEnv };
  }
  return { ...manifest, mcpServers };
}

function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (isRecord(value)) {
    return `{${Object.keys(value)
      .sort()
      .map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`)
      .join(",")}}`;
  }
  return JSON.stringify(value);
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
