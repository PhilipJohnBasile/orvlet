import { execFile } from "node:child_process";
import { constants } from "node:fs";
import { access, readFile } from "node:fs/promises";
import { release } from "node:os";
import { dirname, join } from "node:path";
import { app, ipcMain, shell } from "electron";
import {
  APPLE_CONNECTOR_IDS,
  APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS,
  appleDataHelperStatusSchema,
  isAppleConnectorId,
  PlatformChannels,
  type AppleConnectorId,
  type AppleConnectorsStatus,
} from "@orvlet/shared";

/**
 * Apple data connectors in Electron Main (specs/apple-connectors.md): locates the helper, reads
 * the macOS privacy state and shows the privacy prompt only when the user asks for it. Main never
 * reads calendar, reminder or contact data itself; the agent's MCP server does.
 */

interface Logger {
  info(message: string): void;
  warn(message: string): void;
}

const STATUS_TIMEOUT_MS = 10_000;
/** The macOS prompt waits for the user. */
const REQUEST_TIMEOUT_MS = 5 * 60_000;
/** EventKit's full-access API used by the helper needs macOS 14 (Darwin 23). */
const MINIMUM_DARWIN_MAJOR = 23;

const AUTOMATION_SETTINGS_URL = "x-apple.systempreferences:com.apple.preference.security?Privacy_Automation";
const PRIVACY_SETTINGS_URLS: Record<AppleConnectorId, string> = {
  calendar: "x-apple.systempreferences:com.apple.preference.security?Privacy_Calendars",
  reminders: "x-apple.systempreferences:com.apple.preference.security?Privacy_Reminders",
  contacts: "x-apple.systempreferences:com.apple.preference.security?Privacy_Contacts",
  notes: AUTOMATION_SETTINGS_URL,
  mail: AUTOMATION_SETTINGS_URL,
  music: AUTOMATION_SETTINGS_URL,
  // Reading Messages needs Full Disk Access, which macOS never prompts for.
  messages: "x-apple.systempreferences:com.apple.preference.security?Privacy_AllFiles",
  maps: "x-apple.systempreferences:com.apple.preference.security",
  shortcuts: "x-apple.systempreferences:com.apple.preference.security",
};

/** Where the helper lives; computed without I/O so Main can hand it to each Host at spawn. */
export function appleDataHelperCandidatePath(): string | null {
  if (process.platform !== "darwin") return null;
  return app.isPackaged
    ? join(process.resourcesPath, "apple-data", "orvlet-apple-data")
    : join(app.getAppPath(), "resources", "apple-data", "orvlet-apple-data");
}

/** The running app bundle: Orvlet.app when packaged, Electron.app in development. */
function appBundlePath(): string | null {
  const contents = dirname(dirname(app.getPath("exe")));
  return contents.endsWith(".app/Contents") ? dirname(contents) : null;
}

async function missingUsageDescriptions(bundlePath: string | null): Promise<AppleConnectorId[]> {
  const needingDescription = APPLE_CONNECTOR_IDS.filter((id) => APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS[id] !== null);
  if (!bundlePath) return needingDescription;
  let plist = "";
  try {
    plist = await readFile(join(bundlePath, "Contents", "Info.plist"), "utf8");
  } catch {
    return needingDescription;
  }
  return APPLE_CONNECTOR_IDS.filter((id) => {
    const key = APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS[id];
    return key !== null && !plist.includes(`<key>${key}</key>`);
  });
}

function runHelper(path: string, args: string[], timeoutMs: number): Promise<string> {
  return new Promise((resolvePromise, rejectPromise) => {
    execFile(path, args, { timeout: timeoutMs, maxBuffer: 64 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        rejectPromise(new Error(`${error.message}${stderr ? `: ${String(stderr).trim().slice(0, 500)}` : ""}`));
        return;
      }
      resolvePromise(String(stdout));
    });
  });
}

function parseHelperStatus(output: string) {
  const line = output.trim().split("\n").at(-1) ?? "";
  return appleDataHelperStatusSchema.parse(JSON.parse(line));
}

export interface DesktopAppleConnectors {
  getStatus(): Promise<AppleConnectorsStatus>;
  requestAccess(connector: AppleConnectorId): Promise<AppleConnectorsStatus>;
}

export function createDesktopAppleConnectors(options: { logger: Logger }): DesktopAppleConnectors {
  const bundlePath = process.platform === "darwin" ? appBundlePath() : null;

  async function base(): Promise<{ status: AppleConnectorsStatus; helperPath: string | null }> {
    if (process.platform !== "darwin") {
      return {
        helperPath: null,
        status: {
          supported: false,
          unsupportedReason: "Apple data connectors are available on macOS only.",
          helperAvailable: false,
          usageDescriptionMissing: [],
        },
      };
    }
    const darwinMajor = Number.parseInt(release().split(".")[0] ?? "0", 10) || 0;
    if (darwinMajor < MINIMUM_DARWIN_MAJOR) {
      return {
        helperPath: null,
        status: {
          supported: false,
          unsupportedReason: "Apple data connectors need macOS 14 or later.",
          helperAvailable: false,
          usageDescriptionMissing: [],
        },
      };
    }
    const candidate = appleDataHelperCandidatePath();
    let helperPath: string | null = null;
    if (candidate) {
      try {
        await access(candidate, constants.X_OK);
        helperPath = candidate;
      } catch {
        helperPath = null;
      }
    }
    return {
      helperPath,
      status: {
        supported: true,
        helperAvailable: helperPath !== null,
        ...(helperPath ? {} : { unsupportedReason: "The Apple data helper was not built (a Swift toolchain is needed)." }),
        usageDescriptionMissing: await missingUsageDescriptions(bundlePath),
        ...(bundlePath ? { permissionOwner: bundlePath } : {}),
      },
    };
  }

  async function getStatus(): Promise<AppleConnectorsStatus> {
    const { status, helperPath } = await base();
    if (!helperPath) return status;
    try {
      return { ...status, authorization: parseHelperStatus(await runHelper(helperPath, ["status"], STATUS_TIMEOUT_MS)) };
    } catch (error) {
      options.logger.warn(`[apple-data] status failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ...status, error: "The permission state could not be read." };
    }
  }

  async function requestAccess(connector: AppleConnectorId): Promise<AppleConnectorsStatus> {
    const { status, helperPath } = await base();
    if (!helperPath) return status;
    if (status.usageDescriptionMissing.includes(connector)) {
      // macOS terminates a process that asks without the usage description; say so instead.
      options.logger.warn(
        `[apple-data] not requesting ${connector}: ${APPLE_CONNECTOR_USAGE_DESCRIPTION_KEYS[connector]} is missing from ${bundlePath ?? "the app"}`,
      );
      return getStatus();
    }
    try {
      options.logger.info(`[apple-data] requesting ${connector} access`);
      return {
        ...status,
        authorization: parseHelperStatus(await runHelper(helperPath, ["request", connector], REQUEST_TIMEOUT_MS)),
      };
    } catch (error) {
      options.logger.warn(`[apple-data] request failed: ${error instanceof Error ? error.message : String(error)}`);
      return { ...(await getStatus()), error: "macOS did not complete the permission request." };
    }
  }

  return { getStatus, requestAccess };
}

export function registerAppleConnectorIpcHandlers(connectors: DesktopAppleConnectors): void {
  ipcMain.handle(PlatformChannels.GetAppleConnectorsStatus, () => connectors.getStatus());
  ipcMain.handle(PlatformChannels.RequestAppleConnectorAccess, (_event, connector: unknown) => {
    if (!isAppleConnectorId(connector)) throw new Error("Unknown connector.");
    return connectors.requestAccess(connector);
  });
  ipcMain.handle(PlatformChannels.OpenAppleConnectorPrivacySettings, async (_event, connector: unknown) => {
    if (!isAppleConnectorId(connector) || process.platform !== "darwin") return;
    await shell.openExternal(PRIVACY_SETTINGS_URLS[connector]);
  });
  ipcMain.handle(PlatformChannels.OpenCalendarAccounts, async () => {
    if (process.platform === "darwin") await shell.openExternal("x-apple.systempreferences:com.apple.Internet-Accounts-Settings.extension");
  });
}
