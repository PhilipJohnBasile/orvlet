import type { CopyPayload } from "./assistantCopyPicker.js";

/** Writes one picker choice. Rich copies carry text/html and text/plain together. */
export async function writeCopyPayload(payload: CopyPayload): Promise<void> {
  if (!navigator.clipboard) throw new Error("Clipboard is unavailable");
  if (payload.html !== undefined && typeof ClipboardItem !== "undefined") {
    await navigator.clipboard.write([
      new ClipboardItem({
        "text/html": new Blob([payload.html], { type: "text/html" }),
        "text/plain": new Blob([payload.text], { type: "text/plain" }),
      }),
    ]);
    return;
  }
  await navigator.clipboard.writeText(payload.text);
}
