// The pinned headless Chrome for environment-owned browser tabs (specs/environment-browser-tabs.md, row 3028).
// The first tab on a host downloads one exact Chrome for Testing headless shell, checks its SHA-256 against the value
// pinned here, unpacks it in Orvlet's own folder and never fetches again. Nothing else is downloaded or updated.
import { execFile } from "node:child_process";
import { createHash } from "node:crypto";
import { createWriteStream } from "node:fs";
import { chmod, mkdir, readFile, rename, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";

const run = promisify(execFile);

export const PINNED_CHROME_VERSION = "138.0.7204.49";
export const PINNED_CHROME_BASE_URL = "https://storage.googleapis.com/chrome-for-testing-public";

interface PinnedBuild {
  platform: string;
  sha256: string;
  size: number;
  executable: string;
}

/** SHA-256 and size of the official Apple Silicon chrome-headless-shell zip for the pinned version. */
export const PINNED_CHROME_BUILDS: Readonly<Record<string, PinnedBuild>> = {
  "darwin-arm64": { platform: "mac-arm64", sha256: "e8759d758b2e709bbe241d7b6828d8f531a115010bd476d13a3912967ce72336", size: 92_522_158, executable: "chrome-headless-shell-mac-arm64/chrome-headless-shell" },
};

export type PinnedChromeState = "missing" | "downloading" | "ready" | "unsupported";

export interface PinnedChromeOptions {
  /** Orvlet's own folder for downloaded browsers. */
  dir: string;
  platform?: string;
  arch?: string;
  /** Replaces the Google storage base URL; tests serve a local file. */
  baseUrl?: string;
  /** Tests pin the fixture archive instead of the real one. */
  buildOverride?: PinnedBuild;
  fetchImpl?: typeof fetch;
}

let inflight: Promise<string> | undefined;
let downloading = false;

export function pinnedChromeBuild(platform: string = process.platform, arch: string = process.arch): PinnedBuild | undefined {
  return PINNED_CHROME_BUILDS[`${platform}-${arch}`];
}

export async function pinnedChromeState(options: PinnedChromeOptions): Promise<PinnedChromeState> {
  const build = options.buildOverride ?? pinnedChromeBuild(options.platform, options.arch);
  if (!build) return "unsupported";
  if (downloading) return "downloading";
  const marker = join(options.dir, PINNED_CHROME_VERSION, build.platform, ".verified");
  return (await stat(marker).catch(() => null)) ? "ready" : "missing";
}

/** Returns the pinned executable, downloading and verifying it once if this host does not have it yet. */
export function ensurePinnedChrome(options: PinnedChromeOptions): Promise<string> {
  inflight ??= download(options).finally(() => {
    inflight = undefined;
  });
  return inflight;
}

async function download(options: PinnedChromeOptions): Promise<string> {
  const build = options.buildOverride ?? pinnedChromeBuild(options.platform, options.arch);
  if (!build) throw new Error("Browser tabs are not available on this computer's platform yet.");
  const root = join(options.dir, PINNED_CHROME_VERSION, build.platform);
  const executable = join(root, build.executable);
  const marker = join(root, ".verified");
  if ((await readFile(marker, "utf8").catch(() => "")) === build.sha256 && (await stat(executable).catch(() => null))) return executable;
  downloading = true;
  try {
    await rm(root, { recursive: true, force: true });
    await mkdir(root, { recursive: true });
    const url = `${options.baseUrl ?? PINNED_CHROME_BASE_URL}/${PINNED_CHROME_VERSION}/${build.platform}/chrome-headless-shell-${build.platform}.zip`;
    const response = await (options.fetchImpl ?? fetch)(url);
    if (!response.ok || !response.body) throw new Error(`The browser download failed (${response.status}).`);
    const archive = join(root, "download.zip.part");
    const hash = createHash("sha256");
    let bytes = 0;
    const source = Readable.fromWeb(response.body as never);
    source.on("data", (chunk: Buffer) => {
      hash.update(chunk);
      bytes += chunk.length;
    });
    await pipeline(source, createWriteStream(archive, { mode: 0o600 }));
    if (bytes !== build.size || hash.digest("hex") !== build.sha256) {
      await rm(root, { recursive: true, force: true });
      throw new Error("The downloaded browser did not match its pinned checksum, so it was discarded.");
    }
    const zip = join(root, "download.zip");
    await rename(archive, zip);
    if (process.platform === "darwin") await run("ditto", ["-x", "-k", zip, root]);
    else if (process.platform === "win32") await run("tar", ["-xf", zip, "-C", root]);
    else await run("unzip", ["-q", "-o", zip, "-d", root]);
    await rm(zip, { force: true });
    await chmod(executable, 0o755);
    await writeFile(marker, build.sha256);
    return executable;
  } finally {
    downloading = false;
  }
}
