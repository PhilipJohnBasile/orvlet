import type { PrintPageToPdfResult } from "@orvlet/shared";
import { PlatformChannels } from "@orvlet/shared";
import { ipcMain } from "electron";

/** the same webContents The printing request is sequentialized, preventing repeated triggers Chromium Printing of pipe */
const inFlightSenderIds = new Set<number>();

export function registerDesktopPrintToPdfIpcHandler(logger: {
  warn: (...args: unknown[]) => void;
}) {
  ipcMain.handle(PlatformChannels.PrintToPdf, async (event): Promise<PrintPageToPdfResult> => {
    const senderId = event.sender.id;
    if (inFlightSenderIds.has(senderId)) {
      return { success: false, error: "print_in_progress" };
    }
    inFlightSenderIds.add(senderId);
    try {
      const buffer = await event.sender.printToPDF({
        printBackground: true,
        // The page size is completely renderer Injected @page CSS Deciding to, main Not accepted renderer parameter
        preferCSSPageSize: true,
        margins: { top: 0, bottom: 0, left: 0, right: 0 },
      });
      // Buffer It may be a scattering view, cut off independence ArrayBuffer go again structured clone
      const data = Uint8Array.from(buffer).buffer;
      return { success: true, data };
    } catch (error) {
      logger.warn(
        `[print-to-pdf] Exporting failure error=${error instanceof Error ? error.message : String(error)}`,
      );
      return { success: false, error: "print_failed" };
    } finally {
      inFlightSenderIds.delete(senderId);
    }
  });
}
