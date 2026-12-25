/**
 * How the click target for an HTML artifact is decided.
 *
 * Here HTML means "let me see this page", not "let me look at the metadata card on this page and then open the page from the card".
 * So whenever possible, open the embedded browser directly; otherwise fall back to the artifact tab.
 * The decision shares the same source as `shouldOpenAssistantHtmlInBrowser` (lib/assistantPreviewCards.ts):
 *
 * - `text/html` must be strictly equal; this matches how `WorkflowArtifactBody` decides to render HTML.
 *   Broadening it to `text/html; charset=utf-8` would make the "direct open" and "button on the card" decisions cross.
 * - When there is no browser (Web / mobile remote control), `handleOpenBrowserUrl` only calls `window.open`,
 *   and `file://` cannot be opened there — so fall back to the artifact tab.
 * - In a remote workspace (SSH / WSL / Docker) controlled from a phone, `sourcePath` is not local; use `canRevealArtifactInWorkspace`.
 *
 * When `contentType` is absent (old CLI, cold recovery, or the surface has not been summarized), always fall back to the artifact tab: do not
 * judge the path, never guess.
 */
export function shouldOpenWorkflowArtifactInBrowser(params: {
  contentType?: string;
  supportsEmbeddedBrowser: boolean;
  workspaceIdentity?: string;
  remoteSessionId?: string;
}): boolean {
  return (
    params.contentType === "text/html" &&
    params.supportsEmbeddedBrowser &&
    !params.workspaceIdentity?.trim() &&
    !params.remoteSessionId
  );
}
