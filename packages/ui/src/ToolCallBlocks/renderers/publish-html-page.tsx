// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Visual reply tool cards (row 3187 + WS-1C, specs/visual-replies.md):
// - `PublishHtmlPageToolCallBlock`: renders when a published page targets the side pane
//   (`placement: "pane"`), is still running, or failed. Only auto-opens the side pane for
//   `placement: "pane"` (inline pages render directly above the assistant reply via `VisualReplyToolRow`).
// - `PreviewHtmlPageToolCallBlock`: compact verification step card for `html_preview`.
import { useEffect, useRef } from "react";
import { EyeIcon, PanelsTopLeftIcon } from "lucide-react";
import { useArtifactOpener } from "@/artifacts/ArtifactOpenerContext.js";
import { Button } from "@/components/ui/button.js";
import {
  parseVisualReplyPage,
  parseVisualReplyPreview,
  rememberVisualReplyPage,
} from "@/lib/visualReplies.js";
import { ToolLayout } from "../ToolLayout.js";
import type { ToolCallBlockRenderContext } from "../shared.js";

export function PublishHtmlPageToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const opener = useArtifactOpener();
  const page = parseVisualReplyPage(toolCall.output);
  const finished = toolCall.status === "completed";
  const toolCallId = String((toolCall as { id?: string; toolId?: string }).id ?? toolCall.toolId ?? "");
  const canOpen = Boolean(page && finished && toolCallId && opener?.available && opener.taskId);
  const shouldAutoOpenPane = canOpen && page?.placement === "pane";
  const autoOpened = useRef(false);

  const open = () => {
    if (!page || !canOpen || !opener?.taskId) return;
    rememberVisualReplyPage(opener.taskId, toolCallId, page);
    opener.open({ kind: "visual-reply", title: page.title, toolCallId });
  };

  useEffect(() => {
    if (!shouldAutoOpenPane || autoOpened.current) return;
    autoOpened.current = true;
    open();
    // eslint-disable-next-line react-hooks/exhaustive-deps -- opens once per completed pane-placed card.
  }, [shouldAutoOpenPane]);

  const content = page ? (
    <div className="flex flex-col gap-2 pl-6" data-testid="visual-reply-card">
      <p className="truncate text-ui-sm font-medium text-foreground" data-testid="visual-reply-title">
        {page.title}
      </p>
      <p className="text-ui-xs text-foreground-subtlest">
        {Math.max(1, Math.round(page.bytes / 1024))} KB
        {page.height ? ` · ${page.height}px` : ""}
        {page.embeddedImages > 0 ? ` · ${page.embeddedImages} image${page.embeddedImages === 1 ? "" : "s"} embedded` : ""}
        {" · runs without network or access to your tasks"}
      </p>
      {page.skippedImages.length > 0 ? (
        <ul className="text-ui-xs text-foreground-subtle" data-testid="visual-reply-skipped">
          {page.skippedImages.map((image) => (
            <li key={image.src}>Not embedded: {image.src} ({image.reason})</li>
          ))}
        </ul>
      ) : null}
      <div>
        <Button size="xs" variant="outline" disabled={!canOpen} onClick={open} data-testid="visual-reply-open">
          <PanelsTopLeftIcon className="size-3.5" />
          Open page
        </Button>
        {!opener?.available ? <span className="ml-2 text-ui-xs text-foreground-subtle">Pages open in the desktop app.</span> : null}
      </div>
    </div>
  ) : null;

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={<PanelsTopLeftIcon aria-hidden="true" className="size-4 shrink-0 text-foreground-subtle" />}
      showIcon={context.showIcon !== false}
      canToggle={content !== null && (context.canToggle ?? true)}
      forceOpen={context.forceOpen ?? false}
      autoOpen={content !== null}
      kindLabel={context.kindLabelOverride ?? "Visual reply"}
      sourceLabel={context.sourceLabel}
      primaryText={<span className="truncate text-foreground-subtle">{page?.title ?? "Visual reply"}</span>}
      statusLabel={context.statusLabel}
      statusTooltip={toolCall.status === "failed" ? context.errorText : undefined}
      showFailureStatus={toolCall.status === "failed"}
      isRunning={context.isRunning}
      title={toolCall.title}
      content={content}
    />
  );
}

export function PreviewHtmlPageToolCallBlock(context: ToolCallBlockRenderContext) {
  const { toolCall } = context.toolCallNode;
  const preview = parseVisualReplyPreview(toolCall.output);
  const summaryText = preview
    ? `${preview.width}×${preview.contentHeight}px (${preview.appearance})`
    : "Checking HTML layout";

  const content = preview ? (
    <div className="flex flex-col gap-1.5 pl-6 text-ui-xs text-foreground-subtle" data-testid="visual-reply-preview-card">
      <p>
        Measured {preview.contentHeight}px tall at {preview.width}px wide ({preview.appearance} theme)
        {preview.capturedHeight < preview.contentHeight ? ` · captured top ${preview.capturedHeight}px` : ""}
      </p>
      {preview.consoleMessages.length > 0 ? (
        <ul className="space-y-0.5 font-mono text-ui-xs" data-testid="visual-reply-preview-console">
          {preview.consoleMessages.map((entry, index) => (
            <li key={`${entry.level}-${index}`}>
              [{entry.level}] {entry.text}
            </li>
          ))}
        </ul>
      ) : null}
      {preview.missingImages.length > 0 ? (
        <p data-testid="visual-reply-preview-missing-images">
          Missing images: {preview.missingImages.join(", ")}
        </p>
      ) : null}
    </div>
  ) : null;

  return (
    <ToolLayout
      toolId={toolCall.toolId}
      icon={<EyeIcon aria-hidden="true" className="size-4 shrink-0 text-foreground-subtle" />}
      showIcon={context.showIcon !== false}
      canToggle={content !== null && (context.canToggle ?? true)}
      forceOpen={context.forceOpen ?? false}
      autoOpen={false}
      kindLabel={context.kindLabelOverride ?? "HTML preview"}
      sourceLabel={context.sourceLabel}
      primaryText={<span className="truncate text-foreground-subtle">{summaryText}</span>}
      statusLabel={context.statusLabel}
      statusTooltip={toolCall.status === "failed" ? context.errorText : undefined}
      showFailureStatus={toolCall.status === "failed"}
      isRunning={context.isRunning}
      title={toolCall.title}
      content={content}
    />
  );
}
