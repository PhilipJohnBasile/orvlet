// ============================================================
// html_preview handler (specs/visual-replies.md, WS-1C):
// renders inline html or full-access-gated path in Main's isolated offscreen artifact sandbox and
// returns a PNG screenshot, measured contentHeight, consoleMessages, and missingImages diagnostics.
// ============================================================

import {
  HTML_PREVIEW_TOOL_NAME,
  PreviewHtmlPageInputJsonSchema,
  PreviewHtmlPageInputSchema,
  PreviewHtmlPageOutputJsonSchema,
  PreviewHtmlPageOutputSchema,
  type ModelMessageContent,
  type PreviewHtmlPageOutput,
} from "@orvlet/contracts";
import {
  clampVisualReplyHeight,
  clampVisualReplyPreviewWidth,
} from "@orvlet/shared/visual-replies";
import type { ToolEntry, ToolHandler } from "../types.js";
import { prepareVisualReplyHtml } from "./visual-reply-source.js";

const PREVIEW_TIMEOUT_MS = 25_000;

export function formatPreviewHtmlPageModelContent(raw: unknown): ModelMessageContent {
  const parsed = PreviewHtmlPageOutputSchema.safeParse(raw);
  if (!parsed.success) return "HTML preview completed.";
  const output = parsed.data;
  const lines = [
    `HTML preview at ${output.width}px (${output.appearance}): contentHeight=${output.contentHeight}px, capturedHeight=${output.capturedHeight}px.`,
    `Suggested publish_html_page height: ${clampVisualReplyHeight(output.contentHeight)}.`,
  ];
  if (output.missingImages.length > 0) {
    lines.push(`Missing/unembedded local images: ${output.missingImages.join(", ")}`);
  }
  if (output.consoleMessages.length > 0) {
    lines.push(
      "Console output:",
      ...output.consoleMessages.map((msg) => `  [${msg.level}] ${msg.text}`),
    );
  }
  return [
    { type: "text", text: lines.join("\n") },
    {
      type: "image",
      mediaType: "image/png",
      dataUrl: `data:image/png;base64,${output.screenshotPngBase64}`,
      source: {
        id: "html-preview-screenshot",
        kind: "inline",
        mimeType: "image/png",
        placeholder: "HTML preview screenshot",
      },
    },
  ];
}

const handler: ToolHandler = async (input, context) => {
  const parsed = PreviewHtmlPageInputSchema.parse(input);
  const { html, missingImages } = await prepareVisualReplyHtml(parsed, context);
  const port = context.htmlPreviewPort;
  if (!port) {
    throw new Error(
      "html_preview requires the Orvlet desktop offscreen sandbox renderer, which is not available in this session.",
    );
  }
  const width = clampVisualReplyPreviewWidth(parsed.width);
  const appearance = parsed.appearance ?? "dark";
  const rendered = await port.preview({
    sessionId: String(context.sessionId ?? ""),
    html,
    width,
    appearance,
    abortSignal: context.abortSignal,
  });
  const output: PreviewHtmlPageOutput = {
    status: "previewed",
    width: rendered.width,
    appearance: rendered.appearance,
    contentHeight: rendered.contentHeight,
    capturedHeight: rendered.capturedHeight,
    screenshotPngBase64: rendered.screenshotPngBase64,
    consoleMessages: rendered.consoleMessages,
    missingImages,
  };
  return PreviewHtmlPageOutputSchema.parse(output);
};

export const previewHtmlPageToolEntry: ToolEntry = {
  capability: "Preview a self-contained HTML page offscreen before publishing (returns PNG, contentHeight, console output, and missing images)",
  metadata: {
    name: HTML_PREVIEW_TOOL_NAME,
    description: [
      "Check a self-contained HTML page before publish_html_page / html_render.",
      "Renders offscreen in an isolated no-network sandbox with Orvlet's dark or light theme CSS variables and returns a PNG screenshot, measured contentHeight, capturedHeight, consoleMessages, and missingImages.",
      "Pass exactly one of html (inline HTML) or path (absolute .html path, allowed only in full-access turns).",
      "Use width (240..1600, default 728; ~390 for mobile) and appearance ('dark' | 'light', default 'dark').",
    ].join(" "),
    readOnly: true,
    destructive: false,
    concurrentSafe: true,
    sideEffectScope: "none",
    riskLevel: "low",
    needsApproval: false,
    providerVisible: true,
  },
  inputSchema: PreviewHtmlPageInputJsonSchema,
  outputSchema: PreviewHtmlPageOutputJsonSchema,
  runtimeInputSchema: PreviewHtmlPageInputSchema,
  runtimeOutputSchema: PreviewHtmlPageOutputSchema,
  formatModelContent: formatPreviewHtmlPageModelContent,
  formatUiContent: (raw) => {
    const parsed = PreviewHtmlPageOutputSchema.safeParse(raw);
    if (!parsed.success) return JSON.stringify(raw);
    const { screenshotPngBase64: _png, ...summary } = parsed.data;
    return JSON.stringify(summary);
  },
  handler,
  permission: {
    permission: "read",
    reason: "Previewing an HTML page runs offscreen in a no-network sandbox and changes nothing",
    riskLevel: "low",
    sideEffectScope: "none",
    needsApproval: false,
    patternSources: ["none"],
    denyPriority: "beforeAsk",
  },
  resultBudget: { maxInlineBytes: 4_000_000, maxModelBytes: 16_384, strategy: "truncate" },
  timeout: { kind: "timed", defaultMs: PREVIEW_TIMEOUT_MS, maxMs: PREVIEW_TIMEOUT_MS, allowCallOverride: false },
  cancellation: { supported: true, cleanup: "none", userVisibleMessage: "HTML preview was cancelled" },
  trace: { required: true, propagateToAdapters: false, recordInput: "summary", recordOutput: "summary" },
};
