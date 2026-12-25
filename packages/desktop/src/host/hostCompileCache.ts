import { isAbsolute, join } from "node:path";

// Local Host V8 compile cache (specs/standalone-desktop.md, "Local Host compile cache").
// Imported by the Host bootstrap before the Host bundle loads, so keep this module free of heavy
// imports: it may only use Node built-ins. Every step is optional and only costs speed on failure.

/** Folder under the app config dir that holds one compile-cache directory per Orvlet version. */
export const HOST_COMPILE_CACHE_FOLDER = join("cache", "host-compile");
/** The cache is flushed once this long after the Host module finished loading. */
export const HOST_COMPILE_CACHE_FLUSH_DELAY_MS = 10_000;
/** Directories of other Orvlet versions are removed this long after start. */
export const HOST_COMPILE_CACHE_PRUNE_DELAY_MS = 60_000;

/** The subset of `node:module` this feature uses; tests replace it. */
export interface CompileCacheModule {
  enableCompileCache?: (directory: string) => { status: number; message?: string; directory?: string };
  flushCompileCache?: () => void;
}

export interface HostCompileCacheEnvironment {
  appConfigDir: string;
  version: string;
  env: NodeJS.ProcessEnv;
  compileCacheModule: CompileCacheModule;
}

export type HostCompileCacheResult =
  | { enabled: true; directory: string }
  | { enabled: false; reason: "disabled" | "unavailable" | "no-directory" | "failed" };

/** A version string reduced to one safe path segment, so it can never leave the cache folder. */
export function hostCompileCacheVersionSegment(version: string): string {
  const segment = version.trim().replace(/[^A-Za-z0-9._-]/g, "_").replace(/^\.+/, "_");
  return segment.length > 0 ? segment.slice(0, 64) : "unknown";
}

/** `<app config dir>/cache/host-compile/<version>`, or undefined when it is not absolute. */
export function resolveHostCompileCacheDir(appConfigDir: string, version: string): string | undefined {
  if (!appConfigDir || !isAbsolute(appConfigDir)) {
    return undefined;
  }
  return join(appConfigDir, HOST_COMPILE_CACHE_FOLDER, hostCompileCacheVersionSegment(version));
}

/**
 * Enables Node's compile cache for the modules loaded after this call. Restores
 * `NODE_COMPILE_CACHE` in `env` to its previous value, so nothing the Host starts inherits the
 * cache through the environment. Never throws.
 */
export function enableHostCompileCache(input: HostCompileCacheEnvironment): HostCompileCacheResult {
  const { env, compileCacheModule } = input;
  try {
    if (env.NODE_DISABLE_COMPILE_CACHE !== undefined) {
      return { enabled: false, reason: "disabled" };
    }
    if (typeof compileCacheModule.enableCompileCache !== "function") {
      return { enabled: false, reason: "unavailable" };
    }
    const directory = resolveHostCompileCacheDir(input.appConfigDir, input.version);
    if (!directory) {
      return { enabled: false, reason: "no-directory" };
    }
    const hadVariable = Object.prototype.hasOwnProperty.call(env, "NODE_COMPILE_CACHE");
    const previous = env.NODE_COMPILE_CACHE;
    try {
      const result = compileCacheModule.enableCompileCache(directory);
      // 1 = ENABLED, 2 = ALREADY_ENABLED (node:module constants.compileCacheStatus).
      return result.status === 1 || result.status === 2
        ? { enabled: true, directory }
        : { enabled: false, reason: "failed" };
    } finally {
      if (hadVariable) {
        env.NODE_COMPILE_CACHE = previous;
      } else {
        delete env.NODE_COMPILE_CACHE;
      }
    }
  } catch {
    return { enabled: false, reason: "failed" };
  }
}

/** Writes the cache gathered so far; never throws. */
export function flushHostCompileCache(compileCacheModule: CompileCacheModule): void {
  try {
    compileCacheModule.flushCompileCache?.();
  } catch {
    // The cache is an optimization only.
  }
}

export interface PruneDependencies {
  readdir: (path: string) => Promise<string[]>;
  rm: (path: string, options: { recursive: true; force: true }) => Promise<void>;
}

/**
 * Removes the cache directories of other Orvlet versions. Touches only direct children of
 * `<app config dir>/cache/host-compile`; failures are ignored.
 */
export async function pruneOtherHostCompileCacheVersions(
  appConfigDir: string,
  version: string,
  fs: PruneDependencies,
): Promise<string[]> {
  const current = resolveHostCompileCacheDir(appConfigDir, version);
  if (!current) {
    return [];
  }
  const folder = join(appConfigDir, HOST_COMPILE_CACHE_FOLDER);
  const keep = hostCompileCacheVersionSegment(version);
  let entries: string[];
  try {
    entries = await fs.readdir(folder);
  } catch {
    return [];
  }
  const removed: string[] = [];
  for (const entry of entries) {
    if (entry === keep || entry === "." || entry === ".." || entry.includes("/") || entry.includes("\\")) {
      continue;
    }
    try {
      await fs.rm(join(folder, entry), { recursive: true, force: true });
      removed.push(entry);
    } catch {
      // Left for the next launch.
    }
  }
  return removed;
}

export interface HostBootstrapDependencies extends PruneDependencies {
  /** Returns the app config dir (`{dataBaseDir}/.orvlet/v2`); may throw. */
  getAppConfigDir: () => string;
  version: string;
  env: NodeJS.ProcessEnv;
  compileCacheModule: CompileCacheModule;
  /** Loads the Host bundle. Its failure propagates exactly as a failed entry load did before. */
  importHost: () => Promise<unknown>;
  setTimer: (callback: () => void, delayMs: number) => { unref?: () => unknown };
}

/** Enables the compile cache when possible, then always imports the Host. */
export async function runHostBootstrap(deps: HostBootstrapDependencies): Promise<HostCompileCacheResult> {
  let appConfigDir = "";
  try {
    appConfigDir = deps.getAppConfigDir();
  } catch {
    // Without a data root there is no cache; the Host still starts.
  }
  const compileCache = enableHostCompileCache({
    appConfigDir,
    version: deps.version,
    env: deps.env,
    compileCacheModule: deps.compileCacheModule,
  });
  await deps.importHost();
  if (compileCache.enabled) {
    deps
      .setTimer(() => flushHostCompileCache(deps.compileCacheModule), HOST_COMPILE_CACHE_FLUSH_DELAY_MS)
      .unref?.();
    deps
      .setTimer(() => {
        void pruneOtherHostCompileCacheVersions(appConfigDir, deps.version, deps).catch(() => undefined);
      }, HOST_COMPILE_CACHE_PRUNE_DELAY_MS)
      .unref?.();
  }
  return compileCache;
}
