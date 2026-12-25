// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Shared Copy HTML and Save HTML actions for inline and side-pane visual replies
// (specs/visual-replies.md), going strictly through IPlatformService with browser fallbacks.
import type { IPlatformService } from "@orvlet/shared";
import { toast } from "@/components/ui/toast.js";
import { visualReplyFileName, type VisualReplyPage } from "@/lib/visualReplies.js";

export async function copyVisualReplyHtml(
  html: string,
  platform: Partial<Pick<IPlatformService, "writeClipboardText">> | null | undefined,
): Promise<boolean> {
  try {
    if (platform?.writeClipboardText) {
      await platform.writeClipboardText(html);
      toast("HTML copied to the clipboard");
      return true;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(html);
      toast("HTML copied to the clipboard");
      return true;
    }
  } catch {
    // Fall through to failure notice.
  }
  toast("Could not copy HTML to the clipboard");
  return false;
}

export async function saveVisualReplyHtml(
  page: Pick<VisualReplyPage, "title" | "html">,
  platform: Partial<Pick<IPlatformService, "saveFile">> | null | undefined,
): Promise<boolean> {
  const suggestedName = visualReplyFileName(page.title);
  try {
    const encoded = new TextEncoder().encode(page.html);
    if (platform?.saveFile) {
      const result = await platform.saveFile({
        data: encoded.buffer.slice(encoded.byteOffset, encoded.byteOffset + encoded.byteLength),
        suggestedName,
      });
      if (result.canceled) return false;
      if (!result.success) {
        toast(result.error || "Could not save HTML file");
        return false;
      }
      toast(result.path ? `Saved ${result.path}` : `Saved ${suggestedName}`);
      return true;
    }
    if (typeof document !== "undefined" && typeof Blob !== "undefined" && typeof URL?.createObjectURL === "function") {
      const blob = new Blob([encoded], { type: "text/html;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = suggestedName;
      document.body.appendChild(link);
      link.click();
      link.remove();
      URL.revokeObjectURL(url);
      toast(`Downloaded ${suggestedName}`);
      return true;
    }
  } catch {
    // Fall through to failure notice.
  }
  toast("Could not save HTML file");
  return false;
}
