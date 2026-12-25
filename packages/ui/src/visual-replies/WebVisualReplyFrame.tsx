// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Opaque-origin sandboxed `<iframe sandbox="allow-scripts allow-forms">` fallback for visual
// replies in non-desktop web builds where `platform.artifacts` is unavailable
// (specs/visual-replies.md). Enforces a strict no-network CSP, syncs live Orvlet theme CSS
// variables, reports measured height, confirms http(s) links, and forwards in-page image clicks.
import { useEffect, useMemo, useRef } from "react";
import {
  isSafeExternalLink,
  parseOpenImageNotification,
  type McpAppOpenImageRequest,
} from "@/artifacts/mcpAppBridge.js";
import { useConfirmDialog } from "@/hooks/useConfirmDialog.js";
import { usePlatform } from "@/hooks/usePlatform.js";
import {
  buildWebSandboxVisualReplyHtml,
  type VisualReplyPage,
  type VisualReplyTheme,
} from "@/lib/visualReplies.js";

export function WebVisualReplyFrame({
  page,
  hostTheme,
  containScroll = true,
  onSizeChanged,
  onOpenImage,
  handleOpenLink,
}: {
  page: VisualReplyPage;
  hostTheme: VisualReplyTheme;
  containScroll?: boolean;
  onSizeChanged: (size: { width?: number; height?: number }) => void;
  handleOpenLink?: ((url: string) => boolean) | undefined;
  onOpenImage: (request: McpAppOpenImageRequest) => void;
}) {
  const platform = usePlatform();
  const confirmLink = useConfirmDialog();
  const iframeRef = useRef<HTMLIFrameElement | null>(null);
  const initialThemeRef = useRef(hostTheme);
  const latestRef = useRef({ confirmLink, handleOpenLink, onOpenImage, onSizeChanged, pageTitle: page.title, platform });
  latestRef.current = { confirmLink, handleOpenLink, onOpenImage, onSizeChanged, pageTitle: page.title, platform };

  const srcDoc = useMemo(
    () => buildWebSandboxVisualReplyHtml(page.html, initialThemeRef.current, { containScroll }),
    [containScroll, page.html],
  );

  useEffect(() => {
    const win = iframeRef.current?.contentWindow;
    if (!win) return;
    win.postMessage(
      {
        jsonrpc: "2.0",
        method: "ui/notifications/host-context-changed",
        params: { theme: hostTheme.appearance, styles: { variables: hostTheme.variables } },
      },
      "*",
    );
  }, [hostTheme]);

  useEffect(() => {
    const onMessage = (event: MessageEvent) => {
      const targetWindow = iframeRef.current?.contentWindow;
      if (!targetWindow || event.source !== targetWindow) return;
      const msg = event.data as Record<string, unknown> | null;
      if (!msg || typeof msg !== "object" || msg.jsonrpc !== "2.0" || typeof msg.method !== "string") return;
      const params =
        typeof msg.params === "object" && msg.params !== null && !Array.isArray(msg.params)
          ? (msg.params as Record<string, unknown>)
          : {};
      if (msg.method === "ui/notifications/size-changed") {
        latestRef.current.onSizeChanged({
          ...(typeof params.width === "number" ? { width: params.width } : {}),
          ...(typeof params.height === "number" ? { height: params.height } : {}),
        });
        return;
      }
      if (msg.method === "orvlet/notifications/open-image") {
        const request = parseOpenImageNotification(params);
        if (request) latestRef.current.onOpenImage(request);
        return;
      }
      if (msg.method === "ui/open-link" && isSafeExternalLink(params.url)) {
        const url = params.url;
        if (latestRef.current.handleOpenLink?.(url)) return;
        void latestRef.current
          .confirmLink({
            title: "Open a link from a visual reply?",
            description: `The page “${latestRef.current.pageTitle}” wants to open ${url} in your browser.`,
            confirmLabel: "Open link",
          })
          .then((approved) => {
            if (approved) latestRef.current.platform.openExternal?.(url);
          });
      }
    };
    window.addEventListener("message", onMessage);
    return () => window.removeEventListener("message", onMessage);
  }, []);

  return (
    <iframe
      ref={iframeRef}
      title={`${page.title} · visual reply (no network, no access to your tasks)`}
      sandbox="allow-scripts allow-forms"
      srcDoc={srcDoc}
      className="h-full w-full border-0 bg-transparent"
      data-testid="visual-reply-web-frame"
    />
  );
}
