// Local HTML, PDF and video paths clicked in a chat message open in the browser pane instead of an
// external app (specs/browser-pane-refresh-2026-10.md, row 1901). Pure.
import { isAssistantPreviewHtmlPath } from "@/lib/assistantFileReferences.js";

const PDF_EXTENSIONS = new Set([".pdf"]);
/** Containers the built-in browser's media engine plays. */
const VIDEO_EXTENSIONS = new Set([".mp4", ".m4v", ".mov", ".webm", ".ogv"]);

export type LocalBrowserPaneFileKind = "html" | "pdf" | "video";

function extensionOf(path: string): string {
  const leaf = path.replace(/\\/g, "/").split("/").pop() ?? "";
  const dot = leaf.lastIndexOf(".");
  return dot > 0 ? leaf.slice(dot).toLowerCase() : "";
}

export function localBrowserPaneFileKind(path: string): LocalBrowserPaneFileKind | null {
  if (isAssistantPreviewHtmlPath(path)) return "html";
  const extension = extensionOf(path);
  if (PDF_EXTENSIONS.has(extension)) return "pdf";
  if (VIDEO_EXTENSIONS.has(extension)) return "video";
  return null;
}

/**
 * True for a file on this computer (no remote workspace identity or session) of a kind the browser
 * pane shows. Remote files stay with the code viewer: a `file:` URL would name the wrong machine.
 */
export function shouldOpenLocalFileInBrowserPane(params: {
  path: string;
  workspaceIdentity?: string;
  workspaceRemoteSessionId?: string;
}): boolean {
  return (
    localBrowserPaneFileKind(params.path) !== null &&
    !params.workspaceIdentity?.trim() &&
    !params.workspaceRemoteSessionId
  );
}
