import type { ArtifactFileTickets } from "./artifactFileTickets.js";
import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import {
  BrowserWindow,
  app,
  dialog,
  ipcMain,
  shell,
  type IpcMainInvokeEvent,
} from "electron";
import {
  ARTIFACT_PARTITION,
  ArtifactPlatformChannels,
  parseArtifactUrl,
  type ArtifactChooseSavePathResult,
  type ArtifactMcpAppMountRequest,
  type ArtifactMountRequest,
  type ArtifactPrintPdfResult,
} from "@orvlet/shared/artifacts";
import type { ArtifactMountStore } from "./artifactMountStore.js";

interface ArtifactLogger {
  info: (message: string) => void;
  warn: (message: string) => void;
}

const OFFSCREEN_LOAD_TIMEOUT_MS = 15_000;
const OFFSCREEN_SETTLE_MS = 400;
const THUMBNAIL_WIDTH = 480;

/**
 * Artifact IPC (specs/artifacts.md). Only the Orvlet interface's own frames may call it; every
 * request is validated here, and a mount's hash must match the bytes Main receives.
 */
export function registerArtifactIpcHandlers(options: {
  store: ArtifactMountStore;
  tickets?: ArtifactFileTickets;
  isAppUrl: (url: string) => boolean;
  logger: ArtifactLogger;
  /** Runs after a mount and before its URL is returned (the partition proxy follows approvals). */
  afterMount?: () => Promise<void>;
}): void {
  const { store, logger } = options;
  const assertAppSender = (event: IpcMainInvokeEvent) => {
    const url = event.senderFrame?.url ?? "";
    if (!options.isAppUrl(url)) throw new Error("Artifact request from an unexpected frame");
  };

  ipcMain.handle(ArtifactPlatformChannels.MountTicket, async (event, request: unknown) => {
    assertAppSender(event);
    if (!options.tickets) throw new Error("Artifact file mounting is unavailable");
    const result = await options.tickets.consume(event.sender.id, request);
    if (result.status === "mounted") await options.afterMount?.();
    return result;
  });
  ipcMain.handle(ArtifactPlatformChannels.Mount, async (event, request: ArtifactMountRequest) => {
    assertAppSender(event);
    const result = await store.mount(request);
    await options.afterMount?.();
    return result;
  });
  ipcMain.handle(
    ArtifactPlatformChannels.MountMcpApp,
    async (event, request: ArtifactMcpAppMountRequest) => {
      assertAppSender(event);
      const result = await store.mountMcpApp(request);
      await options.afterMount?.();
      return result;
    },
  );
  ipcMain.handle(
    ArtifactPlatformChannels.ChooseSavePath,
    async (event, request: { suggestedName?: unknown; extension?: unknown }): Promise<ArtifactChooseSavePathResult> => {
      assertAppSender(event);
      if (request?.extension !== "mp4") throw new Error("Unsupported save type");
      const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
      const dialogOptions = {
        title: "Export MP4",
        defaultPath: join(app.getPath("downloads"), `${sanitizeFileName(request.suggestedName)}.mp4`),
        filters: [{ name: "MP4 video", extensions: ["mp4"] }],
      };
      const choice = parent
        ? await dialog.showSaveDialog(parent, dialogOptions)
        : await dialog.showSaveDialog(dialogOptions);
      if (choice.canceled || !choice.filePath) return { status: "cancelled" };
      return { status: "chosen", path: choice.filePath.toLowerCase().endsWith(".mp4") ? choice.filePath : `${choice.filePath}.mp4` };
    },
  );
  let printing = false;
  ipcMain.handle(
    ArtifactPlatformChannels.PrintPdf,
    async (event, request: { url?: unknown; suggestedName?: unknown }) => {
      assertAppSender(event);
      if (printing) return { status: "failed", error: "A PDF export is already running" };
      const url = await requireMountedUrl(store, request?.url);
      printing = true;
      try {
        return await printArtifactToPdf(event, url, sanitizeFileName(request?.suggestedName));
      } catch (error) {
        logger.warn(`[artifacts] PDF export failed: ${errorMessage(error)}`);
        return { status: "failed", error: "The PDF could not be created" };
      } finally {
        printing = false;
      }
    },
  );
  ipcMain.handle(
    ArtifactPlatformChannels.CaptureThumbnail,
    async (event, request: { url?: unknown }) => {
      assertAppSender(event);
      const url = await requireMountedUrl(store, request?.url);
      try {
        return { pngBase64: await captureArtifactThumbnail(url) };
      } catch (error) {
        logger.warn(`[artifacts] thumbnail failed: ${errorMessage(error)}`);
        return { pngBase64: null };
      }
    },
  );
  ipcMain.handle(ArtifactPlatformChannels.OpenExternal, async (event, request: { url?: unknown }) => {
    assertAppSender(event);
    const url = await requireMountedUrl(store, request?.url);
    const file = await store.resolve(url);
    if (!file) return { opened: false, error: "The artifact is no longer mounted" };
    // A version encrypted at rest has no plaintext copy on disk (specs/encrypted-storage.md).
    if (file.filePath === null) {
      return {
        opened: false,
        error: "This artifact is encrypted at rest, so Orvlet does not write an unencrypted copy for your browser.",
      };
    }
    await shell.openExternal(pathToFileURL(file.filePath).href);
    return { opened: true };
  });
}

async function requireMountedUrl(store: ArtifactMountStore, value: unknown): Promise<string> {
  if (typeof value !== "string" || !parseArtifactUrl(value) || !(await store.resolve(value))) {
    throw new Error("Unknown artifact URL");
  }
  return value;
}

/** A hidden window in the artifact partition: no preload, same policy and request filter. */
async function withOffscreenArtifact<T>(
  url: string,
  run: (window: BrowserWindow) => Promise<T>,
): Promise<T> {
  const window = new BrowserWindow({
    show: false,
    width: 1024,
    height: 768,
    paintWhenInitiallyHidden: true,
    webPreferences: {
      partition: ARTIFACT_PARTITION,
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      webSecurity: true,
      disableDialogs: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  try {
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      window.loadURL(url),
      new Promise((_resolve, reject) => {
        timer = setTimeout(() => reject(new Error("Artifact load timed out")), OFFSCREEN_LOAD_TIMEOUT_MS);
      }),
    ]).finally(() => clearTimeout(timer));
    await new Promise((resolve) => setTimeout(resolve, OFFSCREEN_SETTLE_MS));
    return await run(window);
  } finally {
    if (!window.isDestroyed()) window.destroy();
  }
}

async function printArtifactToPdf(
  event: IpcMainInvokeEvent,
  url: string,
  suggestedName: string,
): Promise<ArtifactPrintPdfResult> {
  const data = await withOffscreenArtifact(url, (window) =>
    window.webContents.printToPDF({ printBackground: true, preferCSSPageSize: true }),
  );
  const parent = BrowserWindow.fromWebContents(event.sender) ?? undefined;
  const dialogOptions = {
    title: "Export PDF",
    defaultPath: join(app.getPath("downloads"), `${suggestedName}.pdf`),
    filters: [{ name: "PDF", extensions: ["pdf"] }],
  };
  const choice = parent
    ? await dialog.showSaveDialog(parent, dialogOptions)
    : await dialog.showSaveDialog(dialogOptions);
  if (choice.canceled || !choice.filePath) return { status: "cancelled" };
  await writeFile(choice.filePath, data);
  return { status: "saved", path: choice.filePath };
}

async function captureArtifactThumbnail(url: string): Promise<string | null> {
  const image = await withOffscreenArtifact(url, (window) => window.webContents.capturePage());
  if (image.isEmpty()) return null;
  const size = image.getSize();
  const scaled =
    size.width > THUMBNAIL_WIDTH ? image.resize({ width: THUMBNAIL_WIDTH, quality: "good" }) : image;
  return scaled.toPNG().toString("base64");
}

function sanitizeFileName(value: unknown): string {
  const raw = typeof value === "string" ? value : "artifact";
  const cleaned = raw
    .replace(/\.[^.]+$/, "")
    .replace(/[^\p{L}\p{N} ._-]+/gu, "-")
    .trim()
    .slice(0, 80);
  return cleaned || "artifact";
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
