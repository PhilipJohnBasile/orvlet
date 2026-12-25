// IPC for the local support bundle (specs/support-bundle-row-1022.md). Native choosers are parented
// to the requesting window; no handler reveals Finder, opens a URL or makes a network request.
import { homedir, hostname } from "node:os";
import { join } from "node:path";
import { BrowserWindow, app, dialog, ipcMain, type WebContents } from "electron";
import { PlatformChannels } from "@orvlet/shared";
import { createAboutSnapshot, formatAboutDetail, readBuildMetadata, resolveInstalledAppVersion } from "./about.js";
import { buildDiagnosticReportText } from "./desktopTroubleshooting.js";
import { getLogDir } from "./logger.js";
import { getAppConfigDir } from "@orvlet/services/node";
import { SupportBundleSession } from "./supportBundleSession.js";

type Logger = {
  info: (...args: unknown[]) => void;
  warn: (...args: unknown[]) => void;
};

function ownerOf(sender: WebContents): BrowserWindow | null {
  if (sender.isDestroyed()) return null;
  const owner = BrowserWindow.fromWebContents(sender);
  return owner && !owner.isDestroyed() ? owner : null;
}

export function registerSupportBundleIpc(logger: Logger): void {
  // One session per IPC sender keeps previews, picked files and opened bundles window-local.
  const sessions = new Map<number, SupportBundleSession>();
  const sessionFor = (sender: WebContents): SupportBundleSession => {
    const existing = sessions.get(sender.id);
    if (existing) return existing;
    const created = new SupportBundleSession({
      homeDir: homedir(),
      hostName: hostname(),
      logDirs: () => [
        { dir: getLogDir(), label: "main" },
        { dir: join(homedir(), ".orvlet", "cli", "log"), label: "agent" },
      ],
      readDiagnosticReport: () =>
        buildDiagnosticReportText({ hardwareAccelerationEnabled: app.isHardwareAccelerationEnabled() }),
      readAbout: () => {
        const buildMetadata = readBuildMetadata();
        return formatAboutDetail(
          createAboutSnapshot({
            appVersion: resolveInstalledAppVersion(app.getVersion(), buildMetadata),
            buildMetadata,
          }),
        );
      },
      chooseFiles: async () => {
        const owner = ownerOf(sender);
        if (!owner) return null;
        const result = await dialog.showOpenDialog(owner, {
          title: "Add exported files to the support bundle",
          properties: ["openFile", "multiSelections"],
          filters: [{ name: "Text exports", extensions: ["json", "jsonl", "csv", "txt", "log", "md"] }],
        });
        return result.canceled ? null : result.filePaths;
      },
      chooseDirectory: async (purpose) => {
        const owner = ownerOf(sender);
        if (!owner) return null;
        const result = await dialog.showOpenDialog(owner, {
          title: purpose === "save" ? "Choose where to save the support bundle" : "Open a saved support bundle",
          buttonLabel: purpose === "save" ? "Save Here" : "Open",
          properties: purpose === "save" ? ["openDirectory", "createDirectory"] : ["openDirectory"],
        });
        return result.canceled ? null : (result.filePaths[0] ?? null);
      },
      logger,
    });
    sessions.set(sender.id, created);
    sender.once("destroyed", () => sessions.delete(sender.id));
    return created;
  };
  ipcMain.handle(PlatformChannels.PickSupportBundleFiles, (event) => sessionFor(event.sender).pickFiles());
  ipcMain.handle(PlatformChannels.PreviewSupportBundle, (event, request: unknown) => sessionFor(event.sender).preview(request));
  ipcMain.handle(PlatformChannels.SaveSupportBundle, (event, request: unknown) => sessionFor(event.sender).save(request));
  // Row 3170: guided triage exports a fresh bundle under the app's temporary folder; no picker, no upload.
  ipcMain.handle(PlatformChannels.ExportTriageSupportBundle, (event) =>
    sessionFor(event.sender).exportForTriage({
      root: join(app.getPath("temp"), "orvlet-triage"),
      dataRoot: getAppConfigDir(),
      appVersion: resolveInstalledAppVersion(app.getVersion()),
    }),
  );
  ipcMain.handle(PlatformChannels.OpenSupportBundle, (event) => sessionFor(event.sender).openSaved());
  ipcMain.handle(PlatformChannels.SaveSupportBundleDraft, (event, request: unknown) => sessionFor(event.sender).saveDraft(request));
}
