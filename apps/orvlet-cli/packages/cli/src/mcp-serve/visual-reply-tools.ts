// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Two-stage visual reply tools of `orvlet mcp serve` (specs/visual-replies.md, WS-1C):
// `html_preview` (offscreen sandboxed PNG + measured height + console check) and
// `html_render` (publish validated inline HTML). External MCP sessions never read host files via
// `path` — they must pass inline `html` (fail-closed security boundary).
import type { CallToolResult, Tool } from "@modelcontextprotocol/server";
import type {
  McpBridgeClientInfo,
  McpBridgeMethod,
  McpBridgeParams,
  McpBridgeResult,
} from "@orvlet/shared/mcp-bridge";
import {
  HTML_PAGE_MAX_CHARS,
  HTML_PREVIEW_TOOL_NAME,
  HTML_RENDER_TOOL_NAME,
  VISUAL_REPLY_LAYOUT_GUIDE,
  VISUAL_REPLY_MAX_HEIGHT,
  VISUAL_REPLY_MAX_TITLE_LENGTH,
  VISUAL_REPLY_MIN_HEIGHT,
  VISUAL_REPLY_PLACEMENTS,
  VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH,
  VISUAL_REPLY_PREVIEW_MAX_WIDTH,
  VISUAL_REPLY_PREVIEW_MIN_WIDTH,
  findViewportHeightViolation,
  visualReplyAppearanceSchema,
  visualReplyPlacementSchema,
} from "@orvlet/shared/visual-replies";
import { z } from "zod";

type Bridge = <M extends McpBridgeMethod>(
  method: M,
  params: McpBridgeParams<M>,
  client: McpBridgeClientInfo,
) => Promise<McpBridgeResult<M>>;

export const TOOL_HTML_PREVIEW: Tool = {
  name: HTML_PREVIEW_TOOL_NAME,
  title: "Preview an HTML visual reply",
  description: [
    "Render an HTML document in Orvlet's isolated offscreen sandbox (zero network, Orvlet theme CSS variables injected) before publishing with html_render.",
    "Returns a PNG screenshot, measured contentHeight, capturedHeight, consoleMessages, and missingImages.",
    "Pass inline html (external MCP clients cannot read local files via path).",
    VISUAL_REPLY_LAYOUT_GUIDE,
  ].join(" "),
  inputSchema: {
    type: "object",
    properties: {
      html: {
        type: "string",
        minLength: 1,
        maxLength: HTML_PAGE_MAX_CHARS,
        description: "Complete self-contained HTML document (inline CSS and JS).",
      },
      path: {
        type: "string",
        minLength: 1,
        maxLength: 4096,
        description:
          "Absolute path to an .html file. Restricted strictly to full-access in-app turns; refused in supervised and external MCP sessions.",
      },
      width: {
        type: "integer",
        minimum: VISUAL_REPLY_PREVIEW_MIN_WIDTH,
        maximum: VISUAL_REPLY_PREVIEW_MAX_WIDTH,
        default: VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH,
        description: "Viewport width in CSS pixels (240..1600, default 728).",
      },
      appearance: {
        type: "string",
        enum: ["dark", "light"],
        default: "dark",
        description: "Preview color scheme (default dark).",
      },
    },
    additionalProperties: false,
  },
  annotations: { readOnlyHint: true, openWorldHint: false },
};

export const TOOL_HTML_RENDER: Tool = {
  name: HTML_RENDER_TOOL_NAME,
  title: "Render an HTML visual reply",
  description: [
    "Publish a finished self-contained HTML page (chart, diagram, comparison, mockup) inline above the assistant reply.",
    "Run html_preview first and pass its measured contentHeight as height.",
    VISUAL_REPLY_LAYOUT_GUIDE,
  ].join(" "),
  inputSchema: {
    type: "object",
    properties: {
      title: {
        type: "string",
        minLength: 1,
        maxLength: VISUAL_REPLY_MAX_TITLE_LENGTH,
        description: "Short page title shown in the frame controls and side-pane tab.",
      },
      html: {
        type: "string",
        minLength: 1,
        maxLength: HTML_PAGE_MAX_CHARS,
        description: "Complete self-contained HTML document.",
      },
      path: {
        type: "string",
        minLength: 1,
        maxLength: 4096,
        description:
          "Absolute path to an .html file. Restricted strictly to full-access in-app turns; refused in supervised and external MCP sessions.",
      },
      height: {
        type: "integer",
        minimum: VISUAL_REPLY_MIN_HEIGHT,
        maximum: VISUAL_REPLY_MAX_HEIGHT,
        description: "Measured height in CSS pixels (80..20000), from html_preview contentHeight.",
      },
      placement: {
        type: "string",
        enum: [...VISUAL_REPLY_PLACEMENTS],
        default: "inline",
        description: "Render inline above the reply (default) or open directly in the side pane.",
      },
    },
    required: ["title"],
    additionalProperties: false,
  },
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
};

export const VISUAL_REPLY_TOOLS: readonly Tool[] = [TOOL_HTML_PREVIEW, TOOL_HTML_RENDER];

export const visualReplyInputSchemas = {
  [HTML_PREVIEW_TOOL_NAME]: z
    .object({
      html: z.string().min(1).max(HTML_PAGE_MAX_CHARS).optional(),
      path: z.string().min(1).max(4096).optional(),
      width: z
        .number()
        .int()
        .min(VISUAL_REPLY_PREVIEW_MIN_WIDTH)
        .max(VISUAL_REPLY_PREVIEW_MAX_WIDTH)
        .default(VISUAL_REPLY_PREVIEW_DEFAULT_WIDTH),
      appearance: visualReplyAppearanceSchema.default("dark"),
    })
    .strict(),
  [HTML_RENDER_TOOL_NAME]: z
    .object({
      title: z.string().trim().min(1).max(VISUAL_REPLY_MAX_TITLE_LENGTH),
      html: z.string().min(1).max(HTML_PAGE_MAX_CHARS).optional(),
      path: z.string().min(1).max(4096).optional(),
      height: z.number().int().min(VISUAL_REPLY_MIN_HEIGHT).max(VISUAL_REPLY_MAX_HEIGHT).optional(),
      placement: visualReplyPlacementSchema.default("inline"),
    })
    .strict(),
} as const;

export type VisualReplyToolName = keyof typeof visualReplyInputSchemas;

function toolError(message: string): CallToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function validateInlineHtmlSource(input: { html?: string; path?: string }): { html: string } | { error: string } {
  const hasHtml = input.html !== undefined;
  const hasPath = input.path !== undefined;
  if (hasHtml && hasPath) {
    return { error: "Pass either html or path, not both." };
  }
  if (!hasHtml && !hasPath) {
    return { error: "Pass either html or path." };
  }
  if (hasPath) {
    return {
      error: "Pass html instead of path: only full-access turns may pass a file path.",
    };
  }
  const html = input.html!;
  const violation = findViewportHeightViolation(html);
  if (violation) return { error: violation.message };
  return { html };
}

export async function runVisualReplyTool(
  name: VisualReplyToolName,
  input: unknown,
  client: McpBridgeClientInfo,
  bridge: Bridge,
): Promise<CallToolResult> {
  if (name === HTML_PREVIEW_TOOL_NAME) {
    const args = input as z.infer<(typeof visualReplyInputSchemas)[typeof HTML_PREVIEW_TOOL_NAME]>;
    const source = validateInlineHtmlSource(args);
    if ("error" in source) return toolError(source.error);
    const preview = await bridge(
      "visualReply.preview",
      {
        html: source.html,
        width: args.width,
        appearance: args.appearance,
      },
      client,
    );
    const summary = {
      status: "previewed" as const,
      width: preview.width,
      appearance: preview.appearance,
      contentHeight: preview.contentHeight,
      capturedHeight: preview.capturedHeight,
      consoleMessages: preview.consoleMessages,
      missingImages: preview.missingImages,
    };
    return {
      content: [
        { type: "text", text: JSON.stringify(summary, null, 2) },
        { type: "image", mimeType: "image/png", data: preview.screenshotPngBase64 },
      ],
      structuredContent: {
        ...summary,
        screenshotPngBase64: preview.screenshotPngBase64,
      },
    };
  }

  const args = input as z.infer<(typeof visualReplyInputSchemas)[typeof HTML_RENDER_TOOL_NAME]>;
  const source = validateInlineHtmlSource(args);
  if ("error" in source) return toolError(source.error);
  const rendered = await bridge(
    "visualReply.render",
    {
      title: args.title,
      html: source.html,
      ...(args.height !== undefined ? { height: args.height } : {}),
      placement: args.placement,
    },
    client,
  );
  return {
    content: [{ type: "text", text: JSON.stringify(rendered, null, 2) }],
    structuredContent: rendered as unknown as Record<string, unknown>,
  };
}
