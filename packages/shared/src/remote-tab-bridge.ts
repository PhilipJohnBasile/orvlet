// Remote tab bridge (specs/environment-browser-tabs.md, row 3055): connects a host-side Chrome page to the device that
// controls the tab. Copy/cut text goes to that device's clipboard, a page file picker is answered from that device, a
// finished download stays on the host until that device accepts it (and is revoked when the tab closes), a popup becomes
// its own tab, and page audio is never sent (the host's Chrome runs muted and this bridge has no audio channel).
// The page is structural (no Playwright import) so the desktop Main and the CLI adapters share one bridge.
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export interface BridgeFileChooser {
  isMultiple(): boolean;
  setFiles(files: Array<{ name: string; mimeType: string; buffer: Buffer }>): Promise<void>;
}

export interface BridgeDownload {
  saveAs(path: string): Promise<void>;
  suggestedFilename(): string;
}

/** The slice of a Playwright page the bridge uses. */
export interface BridgePage {
  exposeBinding(name: string, callback: (source: unknown, action: "copy" | "cut", text: string) => void): Promise<void>;
  addInitScript(script: string): Promise<void>;
  on(event: "filechooser", handler: (chooser: BridgeFileChooser) => void): unknown;
  on(event: "download", handler: (download: BridgeDownload) => void): unknown;
  on(event: "popup", handler: (page: BridgePage) => void): unknown;
}

export type BridgeEvent =
  | { kind: "clipboard"; tabId: string; action: "copy" | "cut"; text: string }
  | { kind: "file-picker"; tabId: string; requestId: string; multiple: boolean }
  | { kind: "download"; tabId: string; downloadId: string; name: string; size: number }
  | { kind: "download-revoked"; tabId: string; downloadId: string }
  | { kind: "popup"; tabId: string; popupTabId: string };

export interface RemoteTabBridgeOptions {
  /** The device holding control of the tab, or null. Events go to that device only. */
  controllerOf(tabId: string): string | null;
  emit(deviceId: string, event: BridgeEvent): void;
  /** Registers a popup page as a tab of its own and returns its id. */
  openPopup(page: BridgePage, openerTabId: string): string;
  /** Largest download kept on the host. */
  maxDownloadBytes?: number;
}

/** Chrome flag that keeps page audio on the host. */
export const MUTE_AUDIO_ARG = "--mute-audio";

interface Held {
  tabId: string;
  path: string;
  name: string;
}

export class RemoteTabBridge {
  private readonly downloads = new Map<string, Held>();
  private readonly pickers = new Map<string, { tabId: string; chooser: BridgeFileChooser }>();
  private dir: string | undefined;

  constructor(private readonly options: RemoteTabBridgeOptions) {}

  async attach(tabId: string, page: BridgePage): Promise<void> {
    // Copy and cut: the page's own events, reported with the selected text.
    await page.exposeBinding("__orvletClipboard", (_source, action: "copy" | "cut", text: string) => {
      const device = this.options.controllerOf(tabId);
      if (device && (action === "copy" || action === "cut") && typeof text === "string") this.options.emit(device, { kind: "clipboard", tabId, action, text: text.slice(0, 1024 * 1024) });
    });
    // A source string, not a function: this module is compiled without DOM types.
    await page.addInitScript(
      `for (const action of ["copy", "cut"]) {
        document.addEventListener(action, () => {
          const active = document.activeElement;
          const text = active && typeof active.value === "string" && active.selectionStart !== null ? active.value.slice(active.selectionStart ?? 0, active.selectionEnd ?? 0) : String(document.getSelection());
          void window.__orvletClipboard(action, text);
        }, true);
      }`,
    );
    page.on("filechooser", (chooser) => {
      const device = this.options.controllerOf(tabId);
      if (!device) return; // Nobody to answer: the picker stays unanswered, nothing on the host is read.
      const requestId = randomUUID();
      this.pickers.set(requestId, { tabId, chooser });
      this.options.emit(device, { kind: "file-picker", tabId, requestId, multiple: chooser.isMultiple() });
    });
    page.on("download", (download) => {
      void (async () => {
        this.dir ??= await mkdtemp(join(tmpdir(), "orvlet-tab-downloads-"));
        const downloadId = randomUUID();
        const path = join(this.dir, downloadId);
        await download.saveAs(path);
        const size = (await stat(path)).size;
        if (size > (this.options.maxDownloadBytes ?? 512 * 1024 * 1024)) {
          await rm(path, { force: true });
          return;
        }
        this.downloads.set(downloadId, { tabId, path, name: download.suggestedFilename() });
        const device = this.options.controllerOf(tabId);
        if (device) this.options.emit(device, { kind: "download", tabId, downloadId, name: download.suggestedFilename(), size });
      })().catch(() => undefined);
    });
    page.on("popup", (popup) => {
      const popupTabId = this.options.openPopup(popup, tabId);
      const device = this.options.controllerOf(tabId);
      if (device) this.options.emit(device, { kind: "popup", tabId, popupTabId });
    });
  }

  /** The device chose files (bytes come from the device); the page receives them. A refusal cancels the picker. */
  async answerPicker(requestId: string, files: Array<{ name: string; mimeType: string; bytes: Uint8Array }> | null): Promise<boolean> {
    const pending = this.pickers.get(requestId);
    if (!pending) return false;
    this.pickers.delete(requestId);
    await pending.chooser.setFiles((files ?? []).map((file) => ({ name: file.name, mimeType: file.mimeType, buffer: Buffer.from(file.bytes) })));
    return true;
  }

  /** The user accepted: the bytes leave the host once, and the host copy is deleted. */
  async acceptDownload(downloadId: string): Promise<{ name: string; bytes: Uint8Array } | null> {
    const held = this.downloads.get(downloadId);
    if (!held) return null;
    this.downloads.delete(downloadId);
    try {
      return { name: held.name, bytes: new Uint8Array(await readFile(held.path)) };
    } finally {
      await rm(held.path, { force: true });
    }
  }

  async declineDownload(downloadId: string): Promise<void> {
    const held = this.downloads.get(downloadId);
    this.downloads.delete(downloadId);
    if (held) await rm(held.path, { force: true });
  }

  hasDownload(downloadId: string): boolean {
    return this.downloads.has(downloadId);
  }

  /** Closing the tab revokes every outstanding offer and deletes the bytes. */
  async tabClosed(tabId: string): Promise<void> {
    for (const [id, held] of this.downloads) {
      if (held.tabId !== tabId) continue;
      this.downloads.delete(id);
      await rm(held.path, { force: true });
      const device = this.options.controllerOf(tabId);
      if (device) this.options.emit(device, { kind: "download-revoked", tabId, downloadId: id });
    }
    for (const [id, picker] of this.pickers) if (picker.tabId === tabId) this.pickers.delete(id);
  }

  async dispose(): Promise<void> {
    if (this.dir) await rm(this.dir, { recursive: true, force: true });
    this.downloads.clear();
    this.pickers.clear();
  }
}
