// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Electron IPC adapter for contextual native Print dialog (`PlatformChannels.PrintDocument`,
// specs/macos-native-preview-and-ui-diet.md).
import { BrowserWindow, ipcMain, type WebContents } from "electron";
import { PlatformChannels, type PrintDocumentResult } from "@orvlet/shared";
import {
  createDesktopPrintDocumentHandler,
  type HiddenPrintWindow,
} from "./desktopPrintDocumentCore.js";

export {
  MAX_PRINT_DOCUMENT_HTML_BYTES,
  PRINT_DOCUMENT_CSP,
  PRINT_DOCUMENT_LOAD_TIMEOUT_MS,
  createDesktopPrintDocumentHandler,
  normalizePrintCallbackOutcome,
  prepareCspSafePrintHtml,
  sanitizePrintDocumentTitle,
  type HiddenPrintWindow,
  type PrintDocumentHandlerDeps,
  type PrintableWebContents,
} from "./desktopPrintDocumentCore.js";

function createDefaultHiddenPrintWindow(title: string): HiddenPrintWindow {
  const printHost = new BrowserWindow({
    show: false,
    width: 1024,
    height: 768,
    paintWhenInitiallyHidden: true,
    title: title || "Print",
    webPreferences: {
      sandbox: true,
      contextIsolation: true,
      nodeIntegration: false,
      nodeIntegrationInSubFrames: false,
      nodeIntegrationInWorker: false,
      javascript: false,
      webSecurity: true,
      allowRunningInsecureContent: false,
      disableDialogs: true,
      webviewTag: false,
      spellcheck: false,
    },
  });
  printHost.webContents.setWindowOpenHandler(() => ({ action: "deny" }));
  printHost.webContents.on("will-navigate", (event, url) => {
    if (!url.startsWith("data:text/html;")) event.preventDefault();
  });
  printHost.webContents.on("will-redirect", (event) => event.preventDefault());
  return printHost as unknown as HiddenPrintWindow;
}

export function registerDesktopPrintDocumentIpcHandler(logger: {
  warn: (...args: unknown[]) => void;
}): void {
  const handlePrint = createDesktopPrintDocumentHandler({
    logger,
    createPrintWindow: createDefaultHiddenPrintWindow,
  });
  ipcMain.handle(
    PlatformChannels.PrintDocument,
    (event, request?: unknown): Promise<PrintDocumentResult> =>
      handlePrint(event.sender as WebContents, request),
  );
}
