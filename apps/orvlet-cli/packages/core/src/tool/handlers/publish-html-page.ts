// ============================================================
// publish_html_page / html_render handler (specs/visual-replies.md, row 3187, WS-1C):
// validates inline html or full-access-gated path, rejects vh / root 100% heights, embeds local
// images as verified data URIs, and returns the persisted visual reply output.
// ============================================================

import {
  HTML_RENDER_TOOL_NAME,
  PUBLISH_HTML_PAGE_TOOL_NAME,
  PublishHtmlPageInputJsonSchema,
  PublishHtmlPageInputSchema,
  PublishHtmlPageOutputJsonSchema,
  PublishHtmlPageOutputSchema,
  VISUAL_REPLY_LAYOUT_GUIDE,
  type ModelMessageContent,
  type PublishHtmlPageOutput,
} from "@orvlet/contracts";
import { clampVisualReplyHeight } from "@orvlet/shared/visual-replies";
import type { ToolEntry, ToolHandler } from "../types.js";
import { embedLocalImages, prepareVisualReplyHtml } from "./visual-reply-source.js";

export { embedLocalImages };

function formatPublishHtmlPageModelContent(raw: unknown): ModelMessageContent {
  const parsed = PublishHtmlPageOutputSchema.safeParse(raw);
  if (!parsed.success) return "Visual reply published.";
  const output = parsed.data;
  const where = output.placement === "pane" ? "in the side pane" : "inline above your reply";
  const parts = [
    `Published "${output.title}" ${where} (${Math.max(1, Math.round(output.bytes / 1024))} KB${
      output.height ? `, height ${output.height}px` : ""
    }${output.embeddedImages > 0 ? `, ${output.embeddedImages} image(s) embedded` : ""}).`,
  ];
  if (output.missingImages && output.missingImages.length > 0) {
    parts.push(`Missing/unembedded local images: ${output.missingImages.join(", ")}.`);
  }
  parts.push("Do not restate or narrate what the page already shows.");
  return parts.join(" ");
}

const handler: ToolHandler = async (input, context) => {
  const parsed = PublishHtmlPageInputSchema.parse(input);
  const { html, bytes, embedded, skipped, missingImages } = await prepareVisualReplyHtml(
    parsed,
    context,
  );
  const output: PublishHtmlPageOutput = {
    status: "published",
    title: parsed.title.trim(),
    html,
    bytes,
    embeddedImages: embedded,
    skippedImages: skipped,
    ...(missingImages.length > 0 ? { missingImages } : {}),
    ...(parsed.height !== undefined ? { height: clampVisualReplyHeight(parsed.height) } : {}),
    placement: parsed.placement ?? "inline",
  };
  return PublishHtmlPageOutputSchema.parse(output);
};

export const publishHtmlPageToolEntry: ToolEntry = {
  capability: "Publish a self-contained HTML page (chart, diagram, table, mockup) inline above the reply or in the side pane",
  aliases: [HTML_RENDER_TOOL_NAME],
  metadata: {
    name: PUBLISH_HTML_PAGE_TOOL_NAME,
    description: [
      "Publishes one finished self-contained HTML page (chart, diagram, table, mockup) into this task.",
      "Call html_preview first to verify the rendered screenshot, console output, missing images, and contentHeight, then pass that height here.",
      "Pass exactly one of html (inline HTML) or path (absolute .html path, allowed only in full-access turns).",
      "Defaults to inline placement above your final reply (with pop-out to the side pane); pass placement: 'pane' to open in the side pane instead.",
      "The page runs in an opaque-origin sandbox with no network and no tool access; local project images are embedded when published.",
      VISUAL_REPLY_LAYOUT_GUIDE,
    ].join(" "),
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    sideEffectScope: "session",
    riskLevel: "low",
    needsApproval: false,
    providerVisible: true,
  },
  inputSchema: PublishHtmlPageInputJsonSchema,
  outputSchema: PublishHtmlPageOutputJsonSchema,
  runtimeInputSchema: PublishHtmlPageInputSchema,
  runtimeOutputSchema: PublishHtmlPageOutputSchema,
  formatModelContent: formatPublishHtmlPageModelContent,
  formatUiContent: (raw) => JSON.stringify(raw),
  handler,
  permission: {
    permission: "read",
    reason: "Publishing a visual reply shows it in the task; local project images are embedded safely",
    riskLevel: "low",
    sideEffectScope: "session",
    needsApproval: false,
    patternSources: ["none"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 600_000, maxModelBytes: 2_048, strategy: "truncate" },
  timeout: { kind: "none" },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "Publishing the page was cancelled" },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
