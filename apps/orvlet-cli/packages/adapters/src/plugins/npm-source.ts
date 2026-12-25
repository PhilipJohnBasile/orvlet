// npm package marketplace sources (specs/plugin-sources.md, "npm package sources"). The package is
// fetched with the user's `npm pack --ignore-scripts` (registry specs or a local .tgz only), unpacked
// with the system `tar` into a private temporary folder, and then handled like a Git checkout.
import { execFile } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { mkdir, mkdtemp, readdir, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { isAbsolute, join } from "node:path";
import { promisify } from "node:util";
import { createGunzip } from "node:zlib";

const execFileAsync = promisify(execFile);
const NPM_COMMAND_TIMEOUT_MS = 90_000;
/** Limits of a fetched package before it is unpacked (specs/plugin-sources.md, "npm package sources"). */
export const NPM_PACKAGE_MAX_TARBALL_BYTES = 64 * 1024 * 1024;
export const NPM_PACKAGE_MAX_UNPACKED_BYTES = 256 * 1024 * 1024;

/** Decompressed size of a .tgz, stopping as soon as it exceeds `limit` (then returns null). */
export async function measureUnpackedSize(tarball: string, limit: number): Promise<number | null> {
  return await new Promise((resolve, reject) => {
    let total = 0;
    const input = createReadStream(tarball);
    const gunzip = createGunzip();
    const stop = (value: number | null) => {
      input.destroy();
      gunzip.destroy();
      resolve(value);
    };
    gunzip.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > limit) stop(null);
    });
    gunzip.on("end", () => resolve(total));
    gunzip.on("error", (error) => reject(new NpmSourceError(`The npm package is not a valid .tgz file (${error.message}).`)));
    input.on("error", reject);
    input.pipe(gunzip);
  });
}
const REGISTRY_SPEC = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*(?:@[A-Za-z0-9._~^*<>=|+-]{1,100})?$/u;

export class NpmSourceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "NpmSourceError";
  }
}

/** Validates the part after `npm:`; returns the spec to pass to `npm pack`. */
export function parseNpmSourceSpec(input: string): string {
  const spec = input.trim();
  if (!spec || spec.length > 214 || spec.startsWith("-") || /\s/u.test(spec)) {
    throw new NpmSourceError("Only registry packages and local .tgz files are supported for npm sources.");
  }
  if (isAbsolute(spec)) {
    if (!/\.(tgz|tar\.gz)$/u.test(spec)) throw new NpmSourceError("A local npm source must be a .tgz package file.");
    return spec;
  }
  if (!REGISTRY_SPEC.test(spec)) {
    throw new NpmSourceError("Only registry packages and local .tgz files are supported for npm sources.");
  }
  return spec;
}

/** The exact argv of the fetch, for display and execution (specs/plugin-sources.md). */
export function npmPackArgs(spec: string, destination: string): string[] {
  return ["pack", "--ignore-scripts", "--json", "--pack-destination", destination, "--", spec];
}

function npmEnv(): NodeJS.ProcessEnv {
  return { ...process.env, npm_config_ignore_scripts: "true", npm_config_fund: "false", npm_config_audit: "false", npm_config_update_notifier: "false" };
}

/** A marketplace name for a one-plugin package. */
export function npmPackageMarketplaceName(spec: string): string {
  const base = isAbsolute(spec) ? (spec.split("/").at(-1) ?? "package").replace(/\.(tgz|tar\.gz)$/u, "") : spec.replace(/@[^@/]*$/u, "");
  const name = base.toLowerCase().replace(/^@/u, "").replace(/[@/]/gu, "-").replace(/[^a-z0-9._-]/gu, "-");
  return /^[a-z0-9]/u.test(name) ? name.slice(0, 128) : `npm-${name}`.slice(0, 128);
}

export interface ResolvedNpmSource {
  path: string;
  cleanup: () => Promise<void>;
}

/** Fetches and unpacks the package; the caller removes the folder with `cleanup`. */
export async function resolveNpmPackageSource(spec: string, signal?: AbortSignal): Promise<ResolvedNpmSource> {
  const checked = parseNpmSourceSpec(spec);
  const dir = await mkdtemp(join(tmpdir(), "orvlet-npm-source-"));
  const cleanup = async () => {
    await rm(dir, { force: true, recursive: true });
  };
  try {
    const packDir = join(dir, "pack");
    const extractDir = join(dir, "extract");
    await mkdir(packDir, { recursive: true });
    await mkdir(extractDir, { recursive: true });
    const npmBinary = process.env.ORVLET_NPM_BINARY?.trim() || "npm";
    let stdout: string;
    try {
      ({ stdout } = await execFileAsync(npmBinary, npmPackArgs(checked, packDir), {
        cwd: packDir,
        env: npmEnv(),
        killSignal: "SIGTERM",
        maxBuffer: 10 * 1024 * 1024,
        signal,
        timeout: NPM_COMMAND_TIMEOUT_MS,
      }));
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") throw new NpmSourceError("npm is not installed on this computer.");
      const stderr = String((error as { stderr?: unknown }).stderr ?? "").trim().split("\n").slice(-3).join(" ");
      throw new NpmSourceError(`npm pack ${checked} failed${stderr ? `: ${stderr}` : "."}`);
    }
    const tarballs = (await readdir(packDir)).filter((name) => name.endsWith(".tgz"));
    const fromJson = (() => {
      try {
        const parsed = JSON.parse(stdout) as Array<{ filename?: unknown }>;
        const name = parsed[0]?.filename;
        return typeof name === "string" ? name.replace(/^.*\//u, "") : undefined;
      } catch {
        return undefined;
      }
    })();
    const tarball = fromJson && tarballs.includes(fromJson) ? fromJson : tarballs[0];
    if (!tarball) throw new NpmSourceError(`npm pack ${checked} produced no package file.`);
    const tarballPath = join(packDir, tarball);
    if (statSync(tarballPath).size > NPM_PACKAGE_MAX_TARBALL_BYTES) {
      throw new NpmSourceError(`The npm package ${checked} is larger than 64 MiB.`);
    }
    if ((await measureUnpackedSize(tarballPath, NPM_PACKAGE_MAX_UNPACKED_BYTES)) === null) {
      throw new NpmSourceError(`The npm package ${checked} unpacks to more than 256 MiB.`);
    }
    // bsdtar/GNU tar refuse absolute member paths and `..` by default; links are checked when staged.
    await execFileAsync("tar", ["-xzf", join(packDir, tarball), "-C", extractDir, "--no-same-owner"], {
      signal,
      timeout: NPM_COMMAND_TIMEOUT_MS,
    });
    const root = join(extractDir, "package");
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      throw new NpmSourceError(`The npm package ${checked} has no package folder.`);
    }
    return { path: root, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}

/** A marketplace manifest for a package that is a single plugin, or null. */
export function synthesizeNpmPluginMarketplace(root: string, spec: string): Record<string, unknown> | null {
  const manifestPath = join(root, ".claude-plugin", "plugin.json");
  if (!existsSync(manifestPath)) return null;
  let pluginName: unknown;
  try {
    pluginName = (JSON.parse(readFileSync(manifestPath, "utf8")) as { name?: unknown }).name;
  } catch {
    return null;
  }
  if (typeof pluginName !== "string" || !/^[a-z0-9][a-z0-9._-]{0,127}$/u.test(pluginName)) return null;
  return {
    name: npmPackageMarketplaceName(spec),
    owner: { name: "npm" },
    plugins: [{ name: pluginName, source: "./" }],
  };
}
