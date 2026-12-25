import { constants } from "node:fs";
import { access, stat } from "node:fs/promises";
import { delimiter, join } from "node:path";

export type GodotBinaryResolution =
  | { ok: true; path: string; source: "explicit" | "env" | "path" }
  | { ok: false; reason: "godot-not-found"; detail: string };

async function isExecutableFile(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return (await stat(path)).isFile();
  } catch {
    return false;
  }
}

async function resolveCandidateExecutable(path: string, platform: NodeJS.Platform): Promise<string | undefined> {
  if (await isExecutableFile(path)) return path;
  if (platform === "darwin" && path.endsWith(".app")) {
    const macBinary = join(path, "Contents", "MacOS", "Godot");
    if (await isExecutableFile(macBinary)) return macBinary;
  }
  return undefined;
}

/**
 * Finds a Godot binary without executing it: an explicit path (or macOS `.app` bundle), then
 * `ORVLET_GODOT_PATH`, then `godot`, `godot4`, `godot-mono` and `Godot` on `PATH` (plus standard
 * macOS `/Applications/Godot*.app` bundles on default host lookups). Nothing is downloaded or installed.
 */
export async function resolveGodotBinary(
  options: {
    explicitPath?: string;
    env?: NodeJS.ProcessEnv;
    platform?: NodeJS.Platform;
    searchAppBundles?: boolean;
  } = {},
): Promise<GodotBinaryResolution> {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const explicit = options.explicitPath?.trim();
  if (explicit) {
    const resolved = await resolveCandidateExecutable(explicit, platform);
    if (resolved) return { ok: true, path: resolved, source: "explicit" };
  }
  const fromEnv = env.ORVLET_GODOT_PATH?.trim();
  if (fromEnv) {
    const resolved = await resolveCandidateExecutable(fromEnv, platform);
    if (resolved) return { ok: true, path: resolved, source: "env" };
  }
  const names =
    platform === "win32"
      ? ["godot.exe", "godot4.exe", "godot-mono.exe", "Godot.exe", "godot", "godot4", "godot-mono", "Godot"]
      : ["godot", "godot4", "godot-mono", "Godot"];
  for (const dir of (env.PATH ?? "").split(delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir, name);
      if (await isExecutableFile(candidate)) return { ok: true, path: candidate, source: "path" };
    }
  }
  const searchAppBundles = options.searchAppBundles ?? options.env === undefined;
  if (platform === "darwin" && searchAppBundles) {
    const home = env.HOME?.trim();
    const appCandidates = [
      "/Applications/Godot.app/Contents/MacOS/Godot",
      "/Applications/Godot_mono.app/Contents/MacOS/Godot",
      ...(home
        ? [
            join(home, "Applications", "Godot.app", "Contents", "MacOS", "Godot"),
            join(home, "Applications", "Godot_mono.app", "Contents", "MacOS", "Godot"),
          ]
        : []),
    ];
    for (const candidate of appCandidates) {
      if (await isExecutableFile(candidate)) return { ok: true, path: candidate, source: "path" };
    }
  }
  return {
    ok: false,
    reason: "godot-not-found",
    detail:
      "No Godot binary was found (explicit path, ORVLET_GODOT_PATH, godot/godot4/godot-mono/Godot on PATH, or macOS Godot.app). Nothing was installed.",
  };
}
