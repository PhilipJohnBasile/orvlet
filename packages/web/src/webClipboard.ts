import type { IPlatformService } from "@orvlet/shared";

/** Browser-owned explicit copy; no clipboard reads or permission retries. */
export function createWebClipboard(
  clipboard: Pick<Clipboard, "writeText"> | undefined,
): Pick<IPlatformService, "writeClipboardText"> {
  if (typeof clipboard?.writeText !== "function") return {};
  return {
    writeClipboardText: async (text) => {
      await clipboard.writeText(text);
    },
  };
}
