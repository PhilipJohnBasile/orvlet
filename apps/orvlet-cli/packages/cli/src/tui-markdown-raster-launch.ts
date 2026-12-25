// CLI effects boundary: installed browser + shared OS sandbox; never downloads or escalates.
import { constants } from "node:fs";
import { access, mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { resolveInstalledBrowserExecutable, type PlaywrightChromiumModule } from "@orvlet/adapters/browser";
import { prepareSandboxedSpawn, privateTemporaryEnv } from "@orvlet/shared/command-sandbox-spawn";
import type { BrowserContext } from "playwright-core";
import { loadCliPlaywrightChromium } from "./sea-playwright-runtime.js";

export type MarkdownGraphicsSettings = { mode: "auto" | "off"; browserExecutable?: string };
export type MarkdownBrowser = {
  context: BrowserContext;
  dispose(): Promise<void>;
};
function quoteShell(value: string): string { return "'" + value.replaceAll("'", "'\\''") + "'"; }
async function bubblewrap(): Promise<string> {
  for (const candidate of ["/usr/bin/bwrap", "/bin/bwrap"]) {
    try { await access(candidate, constants.X_OK); return candidate; } catch { /* next installed candidate */ }
  }
  throw new Error("unavailable");
}
export function markdownBrowserOptions(wrapper: string, env: NodeJS.ProcessEnv) {
  // A pipe is Playwright's default. No debugging port, extension or user's profile.
  return {
    executablePath: wrapper, headless: true, chromiumSandbox: true, timeout: 10_000,
    args: ["--disable-background-networking", "--disable-component-update", "--disable-sync",
      "--disable-default-apps", "--no-first-run", "--no-default-browser-check",
      "--disable-extensions", "--disable-features=MediaRouter"],
    env: Object.fromEntries(Object.entries(env).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
    serviceWorkers: "block" as const, acceptDownloads: false, permissions: [] as string[],
    offline: true, viewport: { width: 1920, height: 4096 }, deviceScaleFactor: 1,
  };
}
export async function launchMarkdownBrowser(
  settings: MarkdownGraphicsSettings, env: NodeJS.ProcessEnv,
  load: () => Promise<PlaywrightChromiumModule> = loadCliPlaywrightChromium,
): Promise<MarkdownBrowser> {
  if (settings.mode === "off" || !["darwin", "linux"].includes(process.platform)) throw new Error("unavailable");
  const playwright = await load();
  const executable = resolveInstalledBrowserExecutable(playwright, { executablePath: settings.browserExecutable, env });
  const directory = await mkdtemp(join(tmpdir(), "orvlet-markdown-"));
  let context: BrowserContext | undefined;
  try {
    const profile = join(directory, "profile"); await mkdir(profile, { mode: 0o700 });
    const wrapped = await prepareSandboxedSpawn({
      enforcement: process.platform === "darwin" ? "seatbelt" : "bubblewrap",
      ...(process.platform === "linux" ? { bubblewrapPath: await bubblewrap() } : {}),
      mode: "read-only", network: "off", privateTemporaryRoot: directory,
      extraWritableRoots: [directory], workspaceRoot: directory,
      homeDir: env.HOME, platform: process.platform,
    });
    const wrapper = join(directory, "browser");
    const command = [wrapped.file, ...wrapped.prefixArgs, executable].map(quoteShell).join(" ");
    // Fixed exec stub passes Playwright's argv/pipe descriptors, never source or source-supplied shell.
    await writeFile(wrapper, "#!/bin/sh\nexec " + command + ' "$@"\n', { mode: 0o700 });
    context = await playwright.chromium.launchPersistentContext(profile, markdownBrowserOptions(
      wrapper, { ...env, ...privateTemporaryEnv(directory) },
    ));
    let disposal: Promise<void> | undefined;
    return {
      context,
      dispose() {
        return disposal ??= (async () => {
          await context!.close(); await rm(directory, { recursive: true, force: true });
        })();
      },
    };
  } catch (error) {
    if (context) await context.close();
    await rm(directory, { recursive: true, force: true });
    throw error;
  }
}
