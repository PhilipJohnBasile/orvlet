import { spawn, type SpawnOptions } from "node:child_process";
import { mkdir } from "node:fs/promises";
import { createServer } from "node:net";
import { join } from "node:path";
import { discoverBrowserWebSocketUrl } from "./cdpConnection.js";
import { ensureUserChromeIdentity, type UserChromeIdentity } from "./userChromeIdentity.js";

/**
 * "Launch Chrome for Orvlet" (specs/browser-use.md, "Your Chrome"): starts the installed Chrome
 * with a loopback debugging port and Orvlet's dedicated profile folder, never the everyday one.
 */

export const USER_CHROME_PROFILE_FOLDER = "chrome-for-orvlet";
const READY_TIMEOUT_MS = 20_000;
const READY_POLL_MS = 250;

export function userChromeProfileDirectory(userDataPath: string): string {
  return join(userDataPath, USER_CHROME_PROFILE_FOLDER);
}

/**
 * Extra Chrome switches for automated acceptance runs only (a test HOME has no login keychain, so
 * the fixture supplies a keychain-free switch). Settings never exposes this.
 */
function acceptanceSwitches(): string[] {
  return (process.env.ORVLET_USER_CHROME_TEST_SWITCHES ?? "")
    .split(/\s+/u)
    .filter((value) => /^--[a-z0-9-]+(?:=[\w./:-]+)?$/u.test(value));
}

export function buildUserChromeLaunchArguments(port: number, profileDirectory: string): string[] {
  return [
    `--remote-debugging-port=${port}`,
    `--user-data-dir=${profileDirectory}`,
    "--no-first-run",
    "--no-default-browser-check",
    // Agent tabs must load while another app is in front (an occluded window would stall page loads).
    "--disable-backgrounding-occluded-windows",
    "--disable-renderer-backgrounding",
    "--disable-background-timer-throttling",
    ...acceptanceSwitches(),
    "about:blank",
  ];
}

function shellQuote(value: string): string {
  return /^[\w@%+=:,./-]+$/u.test(value) ? value : `'${value.replace(/'/gu, "'\\''")}'`;
}

/** The command shown in Settings so users can start Chrome for Orvlet themselves. */
export function userChromeLaunchCommand(
  executablePath: string | null,
  port: number,
  profileDirectory: string,
): string {
  const executable =
    executablePath ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
  return [executable, ...buildUserChromeLaunchArguments(port, profileDirectory).slice(0, 4)]
    .map(shellQuote)
    .join(" ");
}

export function findFreeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer();
    server.unref();
    server.once("error", reject);
    server.listen(0, "127.0.0.1", () => {
      const address = server.address();
      const port = typeof address === "object" && address ? address.port : 0;
      server.close(() => (port ? resolve(port) : reject(new Error("No free port was found."))));
    });
  });
}

export async function launchUserChrome(input: {
  executablePath: string;
  profileDirectory: string;
  port: number;
  spawnImpl?: (
    command: string,
    args: string[],
    options: SpawnOptions,
  ) => { unref(): void; once(event: "error", listener: (error: Error) => void): unknown };
  discover?: typeof discoverBrowserWebSocketUrl;
}): Promise<UserChromeIdentity> {
  await mkdir(input.profileDirectory, { recursive: true });
  const identity = await ensureUserChromeIdentity(input.profileDirectory);
  const child = (input.spawnImpl ?? spawn)(
    input.executablePath,
    buildUserChromeLaunchArguments(input.port, input.profileDirectory),
    // Chrome keeps running after Orvlet quits; the user closes it like any other window.
    { detached: true, stdio: "ignore" },
  );
  let spawnError: Error | null = null;
  child.once("error", (error: Error) => {
    spawnError = error;
  });
  child.unref();
  const discover = input.discover ?? discoverBrowserWebSocketUrl;
  const deadline = Date.now() + READY_TIMEOUT_MS;
  while (Date.now() < deadline) {
    if (spawnError)
      throw new Error(`Chrome could not be started: ${(spawnError as Error).message}`);
    try {
      await discover(input.port);
      return identity;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, READY_POLL_MS));
    }
  }
  throw new Error("Chrome started but did not open its debugging port in time.");
}
