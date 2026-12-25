// `orvlet update` (specs/cli-self-update.md): replaces a standalone binary with a newer release from
// the signed release feed after the user confirms, or puts the previous binary back. Runs only when
// the user types it.
import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { chmod, rename, rm, stat } from "node:fs/promises";
import { basename, dirname, join, sep } from "node:path";
import { createInterface } from "node:readline/promises";
import { parseArgs } from "node:util";
import {
  acceptTestBuildReleaseFeed,
  compareReleaseVersions,
  resolveReleaseFeedConfig,
  type ReleaseFeedConfig,
  type ReleasePlatform,
} from "@orvlet/shared/release-feed";
import {
  downloadVerifiedReleaseAsset,
  lookUpVerifiedUpdate,
  type FetchLike,
} from "@orvlet/shared/release-feed-node";

export type CliInstallSource = "standalone" | "app-bundle" | "source" | "script";

export interface UpdateCommandContext {
  argv: readonly string[];
  stdin: NodeJS.ReadableStream & { isTTY?: boolean };
  stdout: NodeJS.WritableStream;
  stderr: NodeJS.WritableStream;
  env: NodeJS.ProcessEnv;
  version: string;
  /** Injectable for tests; default: the running process. */
  install?: { isSea: boolean; execPath: string; scriptPath: string | undefined; platform: string; arch: string };
  fetch?: FetchLike;
  /** Runs `<binary> --version`; default: execFile with a 20 s timeout. */
  runVersion?: (binaryPath: string) => Promise<string>;
  /** Tests pass the feed config directly. */
  feedConfig?: ReleaseFeedConfig;
  /** Injectable for tests; default: the feed a test build embedded (`null` in normal builds). */
  embeddedTestFeed?: unknown;
}

/** Set by scripts/build.mjs from ORVLET_TEST_BUILD_RELEASE_FEED_URL/_KEY; `null` in normal builds. */
declare const __ORVLET_TEST_RELEASE_FEED__: unknown;

function embeddedTestBuildReleaseFeed(): unknown {
  return typeof __ORVLET_TEST_RELEASE_FEED__ === "undefined" ? null : __ORVLET_TEST_RELEASE_FEED__;
}

const USAGE = "Usage: orvlet update [--check] [--yes] [--rollback]\n";

/** Pure: where this CLI came from, which decides whether it can replace itself. */
export function detectCliInstallSource(input: {
  isSea: boolean;
  execPath: string;
  scriptPath: string | undefined;
  exists?: (path: string) => boolean;
}): CliInstallSource {
  const exists = input.exists ?? existsSync;
  const location = input.isSea ? input.execPath : (input.scriptPath ?? input.execPath);
  if (location.split(sep).some((segment) => segment.endsWith(".app"))) return "app-bundle";
  if (input.isSea) return "standalone";
  const marker = `${sep}apps${sep}orvlet-cli${sep}`;
  const index = location.indexOf(marker);
  if (index > 0 && exists(join(location.slice(0, index), ".git"))) return "source";
  return "script";
}

/** The `--version` output names exactly this version (a token equal to it, optionally with "v"). Pure. */
export function reportsExactVersion(output: string, version: string): boolean {
  return output
    .trim()
    .split(/\s+/u)
    .some((token) => token.replace(/^v/u, "") === version);
}

export function cliReleasePlatform(platform: string, arch: string): ReleasePlatform | null {
  if (platform === "darwin" && arch === "arm64") return "darwin-arm64";
  if (platform === "linux" && arch === "arm64") return "linux-arm64";
  if (platform === "linux" && arch === "x64") return "linux-x64";
  return null;
}

function currentInstall(): NonNullable<UpdateCommandContext["install"]> {
  let isSea = false;
  try {
    isSea = (process.getBuiltinModule?.("node:sea") as { isSea?: () => boolean } | undefined)?.isSea?.() === true;
  } catch {
    isSea = false;
  }
  return {
    isSea,
    execPath: process.execPath,
    scriptPath: process.argv[1],
    platform: process.platform,
    arch: process.arch,
  };
}

function defaultRunVersion(binaryPath: string): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(binaryPath, ["--version"], { timeout: 20_000, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) reject(error);
      else resolve(`${stdout}${stderr}`);
    });
  });
}

async function confirm(context: UpdateCommandContext, question: string, assumeYes: boolean): Promise<boolean> {
  if (assumeYes) return true;
  if (!context.stdin.isTTY) {
    context.stderr.write("Pass --yes to continue without a prompt. Nothing was changed.\n");
    return false;
  }
  const reader = createInterface({ input: context.stdin, output: context.stdout });
  try {
    const answer = (await reader.question(question)).trim().toLowerCase();
    return answer === "y" || answer === "yes";
  } finally {
    reader.close();
  }
}

function formatSize(bytes: number): string {
  if (bytes >= 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

async function rollback(context: UpdateCommandContext, binaryPath: string, assumeYes: boolean): Promise<number> {
  const previous = `${binaryPath}.previous`;
  const info = await stat(previous).catch(() => undefined);
  if (!info?.isFile()) {
    context.stderr.write(`There is no previous binary to restore (${previous}).\n`);
    return 1;
  }
  if (!(await confirm(context, `Restore the previous Orvlet CLI over ${binaryPath}? [y/N] `, assumeYes))) {
    context.stderr.write("Rollback cancelled. Nothing was changed.\n");
    return 1;
  }
  const swap = `${binaryPath}.rollback-${process.pid}`;
  await rename(binaryPath, swap);
  try {
    await rename(previous, binaryPath);
  } catch (error) {
    await rename(swap, binaryPath);
    throw error;
  }
  await rename(swap, previous);
  context.stdout.write(`Restored the previous binary at ${binaryPath}. The replaced one is now ${previous}.\n`);
  return 0;
}

export async function runUpdateCommand(context: UpdateCommandContext): Promise<number> {
  let values: { check?: boolean; yes?: boolean; rollback?: boolean; help?: boolean };
  try {
    values = parseArgs({
      args: [...context.argv],
      options: {
        check: { type: "boolean" },
        yes: { type: "boolean" },
        rollback: { type: "boolean" },
        help: { type: "boolean", short: "h" },
      },
      allowPositionals: false,
      strict: true,
    }).values;
  } catch (error) {
    context.stderr.write(`${error instanceof Error ? error.message : String(error)}\n${USAGE}`);
    return 2;
  }
  if (values.help) {
    context.stdout.write(USAGE);
    return 0;
  }
  const install = context.install ?? currentInstall();
  const source = detectCliInstallSource(install);
  if (source === "app-bundle") {
    context.stdout.write(
      "This orvlet command comes with the Orvlet app and updates with it. Use Settings → What's new in the app.\n",
    );
    return 1;
  }
  if (source === "source") {
    context.stdout.write("This orvlet runs from a source checkout. Update it with git pull, then build again.\n");
    return 1;
  }
  if (source === "script") {
    context.stdout.write("This orvlet is not a standalone binary, so it cannot update itself.\n");
    return 1;
  }
  const binaryPath = install.execPath;
  const assumeYes = values.yes === true;
  if (values.rollback) return rollback(context, binaryPath, assumeYes);

  const platform = cliReleasePlatform(install.platform, install.arch);
  if (!platform) {
    context.stderr.write(`No Orvlet CLI releases are published for ${install.platform}-${install.arch}.\n`);
    return 1;
  }
  // A test build's embedded feed counts only as plain http to this Mac with a valid key.
  const testFeed = context.feedConfig
    ? null
    : acceptTestBuildReleaseFeed(
        context.embeddedTestFeed === undefined ? embeddedTestBuildReleaseFeed() : context.embeddedTestFeed,
      );
  if (testFeed) {
    context.stderr.write(`This is a test build: it uses the local test release feed ${testFeed.url}.\n`);
  }
  const config = context.feedConfig
    ? { ok: true as const, config: context.feedConfig }
    : testFeed
      ? { ok: true as const, config: testFeed }
      : // A standalone binary trusts only its built-in key; overrides are for development and tests.
        resolveReleaseFeedConfig(context.env, undefined, false);
  if (!config.ok) {
    context.stderr.write(`${config.problem}\n`);
    return 1;
  }
  const fetchImpl = context.fetch ?? (globalThis.fetch as FetchLike);
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), 30_000);
  const lookup = await lookUpVerifiedUpdate({
    config: config.config,
    fetch: fetchImpl,
    currentVersion: context.version,
    kind: "cli",
    platform,
    signal: controller.signal,
  }).finally(() => clearTimeout(timer));
  if (!lookup.ok) {
    context.stderr.write(`${lookup.problem}\n`);
    return 1;
  }
  if (!lookup.update) {
    context.stdout.write(`Orvlet CLI ${context.version} is up to date.\n`);
    return 0;
  }
  const { release, asset } = lookup.update;
  context.stdout.write(
    [
      `Orvlet CLI ${release.version} is available (installed: ${context.version}).`,
      `  Binary:   ${binaryPath}`,
      `  Download: ${asset.url}`,
      `  Size:     ${formatSize(asset.size)}`,
      `  SHA-256:  ${asset.sha256}`,
      "",
    ].join("\n"),
  );
  if (values.check) return 0;
  if (!(await confirm(context, `Install Orvlet CLI ${release.version} over ${binaryPath}? [y/N] `, assumeYes))) {
    context.stderr.write("Update cancelled. Nothing was changed.\n");
    return 1;
  }
  const directory = dirname(binaryPath);
  const stagedName = `.orvlet-update-${release.version}`;
  const download = await downloadVerifiedReleaseAsset({
    asset,
    directory,
    fileName: stagedName,
    fetch: fetchImpl,
  });
  if (!download.ok) {
    context.stderr.write(`${download.problem}\n`);
    return 1;
  }
  const staged = download.path;
  try {
    await chmod(staged, 0o755);
    const output = await (context.runVersion ?? defaultRunVersion)(staged);
    if (!reportsExactVersion(output, release.version)) {
      throw new Error(`the new binary reported "${output.trim().slice(0, 80)}" instead of ${release.version}`);
    }
  } catch (error) {
    await rm(staged, { force: true });
    context.stderr.write(
      `The downloaded binary failed its check: ${error instanceof Error ? error.message : String(error)}. Nothing was changed.\n`,
    );
    return 1;
  }
  const previous = `${binaryPath}.previous`;
  await rm(previous, { force: true });
  await rename(binaryPath, previous);
  try {
    await rename(staged, binaryPath);
  } catch (error) {
    await rename(previous, binaryPath);
    await rm(staged, { force: true });
    throw error;
  }
  const direction = compareReleaseVersions(release.version, context.version) > 0 ? "Updated" : "Installed";
  context.stdout.write(
    `${direction} ${basename(binaryPath)} to ${release.version}. The previous binary is kept at ${previous} (orvlet update --rollback).\n`,
  );
  return 0;
}
