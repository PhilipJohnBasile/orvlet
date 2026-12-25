import { randomUUID } from "node:crypto";
import { join } from "node:path";
import { app, BrowserWindow, dialog, ipcMain, shell, type IpcMainInvokeEvent } from "electron";
import { openDesktopPath } from "./file-open-apps/openDesktopPath.js";
import {
  FontLibraryChannels as channels,
  fontImportTokenSchema,
  fontLibraryIdSchema,
  downloadableFontIdSchema,
} from "@orvlet/shared/open-weight-fonts";
import { LocalFontStore } from "./localFontLibrary.js";
import { onceWindowDocumentReplaced } from "./windowDocumentReplaced.js";

export function registerFontLibraryIpc(
  isWorkspaceWindow: (window: BrowserWindow) => boolean,
): void {
  const store = new LocalFontStore(join(app.getPath("home"), ".orvlet", "fonts"));
  const pending = new Map<
    number,
    {
      candidate?: { token: string; file: Awaited<ReturnType<typeof store.prepareImport>> };
      dispose: () => void;
    }
  >();

  const ownerOf = (event: IpcMainInvokeEvent): BrowserWindow => {
    const { sender, senderFrame } = event;
    const owner = BrowserWindow.fromWebContents(sender);
    if (!senderFrame || senderFrame !== sender.mainFrame || !owner || !isWorkspaceWindow(owner)) {
      throw new Error("The local font library is only available in an Orvlet workspace window.");
    }
    return owner;
  };
  const broadcast = () => {
    for (const window of BrowserWindow.getAllWindows()) {
      if (!window.isDestroyed() && isWorkspaceWindow(window))
        window.webContents.send(channels.Changed);
    }
  };

  ipcMain.handle(channels.List, (event) => {
    ownerOf(event);
    return store.list();
  });
  ipcMain.handle(channels.Read, async (event, value: unknown) => {
    ownerOf(event);
    const data = await store.read(fontLibraryIdSchema.parse(value));
    return data?.toString("base64") ?? null;
  });
  ipcMain.handle(channels.Install, async (event, value: unknown) => {
    ownerOf(event);
    const id = downloadableFontIdSchema.parse(value);
    if (await store.install(id)) broadcast();
  });
  ipcMain.handle(channels.PickImport, async (event) => {
    const owner = ownerOf(event);
    const sender = event.sender;
    const id = sender.id;
    if (pending.has(id)) throw new Error("A font import is already in progress.");
    const dispose = () => {
      pending.delete(id);
      clearTimeout(expiry);
      stopWatching();
      sender.removeListener("destroyed", dispose);
    };
    const stopWatching = onceWindowDocumentReplaced(sender, dispose);
    const expiry = setTimeout(dispose, 5 * 60_000);
    expiry.unref();
    sender.once("destroyed", dispose);
    const entry: NonNullable<ReturnType<typeof pending.get>> = { dispose };
    pending.set(id, entry);
    try {
      const picked = await dialog.showOpenDialog(owner, {
        title: "Import an open-weight font",
        properties: ["openFile"],
        filters: [{ name: "Font files", extensions: ["woff2", "ttf", "otf"] }],
      });
      if (picked.canceled || !picked.filePaths[0] || pending.get(id) !== entry) return null;
      const file = await store.prepareImport(picked.filePaths[0]);
      if (pending.get(id) !== entry) return null;
      const token = randomUUID();
      entry.candidate = { token, file };
      return { token, data: file.data.toString("base64") };
    } finally {
      if (!entry.candidate && pending.get(id) === entry) dispose();
    }
  });
  ipcMain.handle(channels.FinishImport, async (event, value: unknown, accept: unknown) => {
    ownerOf(event);
    const token = fontImportTokenSchema.parse(value);
    const entry = pending.get(event.sender.id);
    if (typeof accept !== "boolean" || entry?.candidate?.token !== token) {
      throw new Error("The font import has expired. Choose the file again.");
    }
    const { file } = entry.candidate;
    entry.dispose();
    if (accept && (await store.importFont(file))) broadcast();
  });
  ipcMain.handle(channels.Remove, async (event, value: unknown) => {
    ownerOf(event);
    if (await store.remove(fontLibraryIdSchema.parse(value))) broadcast();
  });
  ipcMain.handle(channels.Reveal, async (event, value: unknown) => {
    ownerOf(event);
    const path = await store.findPath(fontLibraryIdSchema.parse(value));
    if (!path) throw new Error("This font is no longer installed.");
    shell.showItemInFolder(path);
  });
  ipcMain.handle(channels.ShowFolder, async (event) => {
    ownerOf(event);
    await store.ensureFolder(true);
    const error = await openDesktopPath(store.directory);
    if (error) throw new Error("The fonts folder could not be opened.");
  });
}
