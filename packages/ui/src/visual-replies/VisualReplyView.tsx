// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A page an agent published into the task (row 3187 + WS-1C, specs/visual-replies.md): shown in
// the MCP Apps sandbox (opaque origin, no network, live Orvlet theme, full screen) with no tool,
// task or session access at all. A link click asks first, then opens the browser; clicking an
// in-page image opens ImagePreviewDialog.
import { useCallback, useMemo, useRef, useState } from "react";
import {
  CheckIcon,
  CopyIcon,
  DownloadIcon,
  MaximizeIcon,
  MinimizeIcon,
  ZoomInIcon,
  ZoomOutIcon,
} from "lucide-react";
import { Button } from "@/components/ui/button.js";
import {
  McpAppFrame,
  type McpAppOpenImageRequest,
  type McpAppSource,
} from "@/artifacts/McpAppView.js";
import type { ArtifactSidePaneTab, VisualReplyArtifactTarget } from "@/artifacts/artifactSidePaneTab.js";
import {
  ImagePreviewDialog,
  type ImagePreviewDialogItem,
} from "@/components/ai-elements/image-preview-dialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import {
  prepareVisualReplyDocumentHtml,
  recallVisualReplyPage,
  resolveVisualReplyOpenImageGallery,
} from "@/lib/visualReplies.js";
import { useVisualReplyTheme } from "./useVisualReplyTheme.js";
import { copyVisualReplyHtml, saveVisualReplyHtml } from "./visualReplyActions.js";

let nextLoad = 0;
const ZOOM_STEPS = [0.5, 0.75, 1, 1.25, 1.5, 2] as const;

export function VisualReplyView({ tab, target }: { tab: ArtifactSidePaneTab; target: VisualReplyArtifactTarget }) {
  const platform = usePlatform();
  const page = recallVisualReplyPage(tab.taskId, target.toolCallId);
  const hostTheme = useVisualReplyTheme();
  const initialThemeRef = useRef(hostTheme);
  const [zoomIndex, setZoomIndex] = useState(2);
  const [expanded, setExpanded] = useState(false);
  const [copiedHtml, setCopiedHtml] = useState(false);
  const [lightboxState, setLightboxState] = useState<{
    open: boolean;
    items: ImagePreviewDialogItem[];
    initialIndex: number;
  }>({ open: false, items: [], initialIndex: 0 });
  const zoom = ZOOM_STEPS[zoomIndex] ?? 1;

  const handleOpenImage = useCallback(
    (request: McpAppOpenImageRequest) => {
      if (!page) return;
      const resolved = resolveVisualReplyOpenImageGallery(page.html, request);
      if (!resolved) return;
      setLightboxState({
        open: true,
        items: resolved.items,
        initialIndex: resolved.initialIndex,
      });
    },
    [page],
  );

  const handleCopyHtml = useCallback(() => {
    if (!page) return;
    void copyVisualReplyHtml(page.html, platform).then((ok) => {
      if (!ok) return;
      setCopiedHtml(true);
      window.setTimeout(() => setCopiedHtml(false), 1600);
    });
  }, [page, platform]);

  const handleSaveHtml = useCallback(() => {
    if (!page) return;
    void saveVisualReplyHtml(page, platform);
  }, [page, platform]);

  const source = useMemo<McpAppSource | null>(() => {
    if (!page) return null;
    const resourceUri = `ui://orvlet/visual-reply/${encodeURIComponent(target.toolCallId)}`;
    nextLoad += 1;
    return {
      key: `${tab.id}:${nextLoad}`,
      workspaceKey: tab.workspaceKey,
      serverName: "visual-reply",
      toolName: "publish_html_page",
      resourceUri,
      readResource: async (uri) => {
        if (uri !== resourceUri) throw new Error("A visual reply can only load its own page.");
        return {
          uri: resourceUri,
          mimeType: "text/html;profile=mcp-app" as const,
          html: prepareVisualReplyDocumentHtml(page.html, initialThemeRef.current, { containScroll: false }),
          meta: {},
        };
      },
      // The page may not call tools, start tasks or reach the session. Opening a link is the one
      // allowed host action, and the bridge confirms it with the user first (describeOpenLink).
      refuseAction: (action) => (action === "openLinks" ? null : "A visual reply cannot use the app, its tools or the session."),
      callTool: async () => {
        throw new Error("A visual reply cannot call tools.");
      },
      describeOpenLink: (url) => ({
        title: "Open a link from a visual reply?",
        description: `The page “${target.title}” wants to open ${url} in your browser.`,
      }),
      toolData: { input: {}, result: null, standalone: true },
    };
  }, [page, tab.id, tab.workspaceKey, target.title, target.toolCallId]);

  if (!source) {
    return (
      <p className="p-4 text-ui-base text-foreground-subtle" data-testid="visual-reply-missing">
        This page is kept with the task. Open it again from the “{target.title}” card in the conversation.
      </p>
    );
  }

  return (
    <div
      className={expanded ? "fixed inset-0 z-50 flex flex-col bg-background" : "flex h-full min-h-0 flex-col"}
      data-testid="visual-reply"
      data-placement="pane"
      data-expanded={expanded}
      data-zoom={zoom}
    >
      <div className="flex shrink-0 items-center gap-1 border-b border-border px-2 py-1">
        <span className="min-w-0 flex-1 truncate text-ui-sm text-foreground-subtle">{target.title}</span>
        <Button size="icon-sm" variant="ghost" aria-label="Zoom out" disabled={zoomIndex === 0} data-testid="visual-reply-zoom-out" onClick={() => setZoomIndex((i) => Math.max(0, i - 1))}>
          <ZoomOutIcon />
        </Button>
        <Button size="xs" variant="ghost" aria-label="Reset zoom" data-testid="visual-reply-zoom-reset" onClick={() => setZoomIndex(2)}>
          {Math.round(zoom * 100)}%
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Zoom in" disabled={zoomIndex === ZOOM_STEPS.length - 1} data-testid="visual-reply-zoom-in" onClick={() => setZoomIndex((i) => Math.min(ZOOM_STEPS.length - 1, i + 1))}>
          <ZoomInIcon />
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Copy HTML" title="Copy HTML" data-testid="visual-reply-copy-html" onClick={handleCopyHtml}>
          {copiedHtml ? <CheckIcon /> : <CopyIcon />}
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label="Save HTML" title="Save HTML" data-testid="visual-reply-save-html" onClick={handleSaveHtml}>
          <DownloadIcon />
        </Button>
        <Button size="icon-sm" variant="ghost" aria-label={expanded ? "Close expanded view" : "Expand"} data-testid="visual-reply-expand" onClick={() => setExpanded((value) => !value)}>
          {expanded ? <MinimizeIcon /> : <MaximizeIcon />}
        </Button>
      </div>
      <div className="min-h-0 flex-1 overflow-auto">
        <div
          className={expanded ? "mx-auto h-full w-full max-w-[min(92vw,1176px)] px-4 py-4" : "h-full w-full"}
          style={{ zoom }}
        >
          <McpAppFrame
            key={source.key}
            source={source}
            hostTheme={hostTheme}
            onOpenImage={handleOpenImage}
            webviewClassName="bg-transparent"
            label={`${target.title} · visual reply (no network, no access to your tasks)`}
            approvalText="This page cannot call tools or reach the app."
          />
        </div>
      </div>
      {lightboxState.open ? (
        <ImagePreviewDialog
          dialogTestId="visual-reply-image-preview"
          open={lightboxState.open}
          onOpenChange={(open) => setLightboxState((current) => ({ ...current, open }))}
          items={lightboxState.items}
          initialIndex={lightboxState.initialIndex}
        />
      ) : null}
    </div>
  );
}
