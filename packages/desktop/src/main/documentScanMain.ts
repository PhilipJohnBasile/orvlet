// Main's IPC for scanning document images to a searchable PDF (specs/document-scan-pdf.md): the native
// open and save panels, the private job folders under the profile, and the bundled helper process.
// Paths and recognized text never reach the log; paths never reach a renderer.
import { constants } from "node:fs";
import { access, copyFile, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, nativeImage, type WebContents } from "electron";
import { DOCUMENT_SCAN_IMAGE_EXTENSIONS, PlatformChannels, documentScanCameraCaptureRequestSchema, documentScanRunRequestSchema } from "@orvlet/shared";
import { createDocumentScan } from "./documentScan.js";
import { runDocumentScanHelper } from "./documentScanHelperProcess.js";
import { logger } from "./logger.js";

export const DOCUMENT_SCAN_HELPER_PATH_ENV = "ORVLET_DOCUMENT_SCAN_HELPER_PATH";
const THUMBNAIL_SIZE = 360;

async function isExecutable(path: string): Promise<boolean> {
  try {
    await access(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

async function thumbnail(path: string): Promise<{ dataUrl: string; width: number; height: number } | null> {
  let image = await nativeImage
    .createThumbnailFromPath(path, { width: THUMBNAIL_SIZE, height: THUMBNAIL_SIZE })
    .catch(() => null);
  if (!image || image.isEmpty()) {
    image = nativeImage.createFromBuffer(await readFile(path));
    if (image.isEmpty()) return null;
    const size = image.getSize();
    const scale = Math.min(1, THUMBNAIL_SIZE / Math.max(size.width, size.height));
    image = image.resize({ width: Math.max(1, Math.round(size.width * scale)), quality: "good" });
  }
  const size = image.getSize();
  return { dataUrl: `data:image/jpeg;base64,${image.toJPEG(80).toString("base64")}`, width: size.width, height: size.height };
}

/** Removes job folders a crash left behind under this profile's scan root. */
async function sweepStaleJobs(root: string): Promise<void> {
  const entries = await readdir(root).catch(() => [] as string[]);
  await Promise.all(
    entries.filter((name) => name.startsWith("job-")).map((name) => rm(join(root, name), { recursive: true, force: true }).catch(() => {})),
  );
}

export function registerDocumentScanIpc(defaultHelperPath: () => string | null): void {
  const root = join(app.getPath("userData"), "document-scan");
  void sweepStaleJobs(root);
  const scan = createDocumentScan({
    pickImages: async () => {
      const window = BrowserWindow.getFocusedWindow();
      const options: Electron.OpenDialogOptions = {
        title: "Choose document images to scan",
        properties: ["openFile", "multiSelections"],
        filters: [{ name: "Images", extensions: [...DOCUMENT_SCAN_IMAGE_EXTENSIONS] }],
      };
      const result = window ? await dialog.showOpenDialog(window, options) : await dialog.showOpenDialog(options);
      return result.canceled ? null : result.filePaths;
    },
    pickSavePath: async (defaultName) => {
      const window = BrowserWindow.getFocusedWindow();
      const options: Electron.SaveDialogOptions = {
        title: "Save the searchable PDF",
        defaultPath: join(app.getPath("documents"), defaultName),
        filters: [{ name: "PDF", extensions: ["pdf"] }],
      };
      const result = window ? await dialog.showSaveDialog(window, options) : await dialog.showSaveDialog(options);
      return result.canceled ? null : (result.filePath ?? null);
    },
    stat: async (path) => {
      const info = await stat(path);
      return { isFile: info.isFile(), size: info.size };
    },
    thumbnail,
    helperPath: async () => {
      const override = process.env[DOCUMENT_SCAN_HELPER_PATH_ENV]?.trim();
      if (override && (await isExecutable(override))) return override;
      const candidate = defaultHelperPath();
      return candidate && (await isExecutable(candidate)) ? candidate : null;
    },
    createJobFolder: async () => {
      await mkdir(root, { recursive: true, mode: 0o700 });
      return mkdtemp(join(root, "job-"));
    },
    writeFile: (path, contents) => writeFile(path, contents, { encoding: "utf8", mode: 0o600 }),
    readFile: async (path) => new Uint8Array(await readFile(path)),
    fileSize: async (path) => (await stat(path)).size,
    copyFile: (from, to) => copyFile(from, to),
    removeFolder: (path) => rm(path, { recursive: true, force: true }).catch(() => {}),
    runHelper: runDocumentScanHelper,
    log: (message) => logger.info(message),
  });

  const watched = new Set<number>();
  const ownerOf = (sender: WebContents): number => {
    if (!watched.has(sender.id)) {
      watched.add(sender.id);
      const id = sender.id;
      sender.once("destroyed", () => {
        watched.delete(id);
        void scan.release(id);
      });
    }
    return sender.id;
  };

  ipcMain.handle(PlatformChannels.ChooseDocumentScanImages, (event, request: unknown) => scan.choose(ownerOf(event.sender), request));
  ipcMain.handle(PlatformChannels.ListDocumentScanCameras, () => scan.listCameras());
  ipcMain.handle(PlatformChannels.CaptureDocumentScanCamera, (event, request: unknown) => {
    const parsed = documentScanCameraCaptureRequestSchema.safeParse(request);
    if (!parsed.success) return { ok: false, message: "The camera capture request was not valid." };
    return scan.captureCameraPage(ownerOf(event.sender), parsed.data);
  });
  ipcMain.handle(PlatformChannels.RunDocumentScan, (event, request: unknown) => {
    const sender = event.sender;
    const parsed = documentScanRunRequestSchema.safeParse(request);
    return scan.run(ownerOf(sender), request, (progress) => {
      if (!sender.isDestroyed()) sender.send(PlatformChannels.DocumentScanProgress, progress);
    }, { autoDeskew: parsed.data?.autoDeskew });
  });
  ipcMain.handle(PlatformChannels.CancelDocumentScan, (event, jobId: unknown) => scan.cancel(ownerOf(event.sender), jobId));
  ipcMain.handle(PlatformChannels.SaveDocumentScan, (event, resultId: unknown) => scan.save(ownerOf(event.sender), resultId));
  ipcMain.handle(PlatformChannels.DiscardDocumentScan, (event, request: unknown) => scan.discard(ownerOf(event.sender), request));
  app.once("before-quit", () => {
    void scan.releaseAll();
  });
}
