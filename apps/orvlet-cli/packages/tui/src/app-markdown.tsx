import { MarkdownRenderable, TextRenderable, detectLinks, type MarkdownOptions } from "@mbears/opentui-core";
import { baseComponents, useRenderer } from "@mbears/opentui-react";
import React from "react";
import { completedGraphicalToken, prepareTerminalGraphicalFallback, prepareTerminalMarkdown } from "./app-markdown-extensions.js";
import { TuiGraphicalBlock, useTuiMarkdownGraphics } from "./app-markdown-graphics.js";
import { getActiveTuiThemeMode } from "./theme/index.js";
import { hasUnsafeTerminalLink, sanitizeTerminalLinkChunks } from "./app-markdown-links.js";
import { createMarkdownSyntaxStyle } from "./app-markdown-theme.js";
import { activeTuiTheme } from "./theme/index.js";

type MarkdownRenderMode = "markdown" | "code" | "plain";

type MarkdownTextProps = {
  backgroundColor?: string;
  content: string;
  foregroundColor?: string;
  mode?: MarkdownRenderMode;
  streaming?: boolean;
  /** Columns the text may use; a Markdown table wider than this is drawn as records (row 1807). */
  width?: number;
};

const h = React.createElement as (
  type: React.ElementType | string,
  props?: Record<string, unknown> | null,
  ...children: React.ReactNode[]
) => React.ReactElement;

function detectMarkdownRenderMode(
  components: Record<string, unknown> = baseComponents,
): MarkdownRenderMode {
  if (typeof components.markdown === "function") return "markdown";
  if (typeof components.code === "function") return "code";
  return "plain";
}

/**
 * OpenTUI's MarkdownRenderable keeps its link detector in `_linkifyMarkdownChunks` (opentui-core
 * 0.2.15, pinned) and offers no option for it. Wrapping it keeps every render path, including the
 * default re-render after a style change, behind the same link admission.
 */
type LinkifyHost = {
  _linkifyMarkdownChunks?: (chunks: never[], context: never) => unknown;
  clearCache?: () => void;
};
const linkGatedHosts = new WeakSet<object>();
function installLinkGate(node: unknown): void {
  const host = node as LinkifyHost | null;
  if (!host || linkGatedHosts.has(host) || typeof host._linkifyMarkdownChunks !== "function") return;
  linkGatedHosts.add(host);
  host._linkifyMarkdownChunks = (chunks, context) =>
    sanitizeTerminalLinkChunks(detectLinks(chunks as never, context as never) as { text: string; link?: { url: string } }[]);
  // Blocks parsed before the ref attached captured the original detector; parse them again.
  host.clearCache?.();
}

export function MarkdownText({
  content,
  foregroundColor,
  mode = detectMarkdownRenderMode(),
  streaming = false,
  width,
}: MarkdownTextProps): React.ReactElement {
  const renderer = useRenderer();
  const graphics = useTuiMarkdownGraphics();
  const graphicalTheme = getActiveTuiThemeMode();
  const theme = activeTuiTheme();
  const textColor = foregroundColor ?? theme.markdownText;
  // Mermaid, display math and checkboxes for the terminal (specs/tui.md, "Diagrams, math and links").
  const rendered = React.useMemo(() => prepareTerminalMarkdown(content, { graphics: !!graphics && mode === "markdown", width }), [content, graphics, mode, width]);
  const renderNode = React.useCallback<NonNullable<MarkdownOptions["renderNode"]>>((token, nodeContext) => {
    if (hasUnsafeTerminalLink(token)) return new TextRenderable(renderer, { content: token.raw, fg: textColor });
    const block = graphics && completedGraphicalToken(token);
    return block ? new TuiGraphicalBlock(renderer, graphics!, block.kind, block.source, graphicalTheme,
      () => new MarkdownRenderable(renderer, {
        content: prepareTerminalGraphicalFallback(block.kind, block.source),
        syntaxStyle: nodeContext.syntaxStyle, conceal: nodeContext.conceal,
        concealCode: nodeContext.concealCode, treeSitterClient: nodeContext.treeSitterClient,
        fg: textColor, width: "100%", streaming: false,
      })) : undefined;
  }, [renderer, textColor, graphics, graphicalTheme]);
  // A new SyntaxStyle on each render marks the Markdown renderable style-dirty, and OpenTUI then rebuilds
  // custom (graphical or plain-link) blocks with its default renderer.
  const syntaxStyle = React.useMemo(() => createMarkdownSyntaxStyle(theme), [theme]);
  if (!content) {
    return h("text", { style: { fg: textColor } }, "");
  }

  if (mode === "markdown") {
    if (syntaxStyle) {
      return h("markdown", {
        ref: installLinkGate,
        conceal: true,
        content: rendered,
        renderNode,
        streaming,
        syntaxStyle,
      });
    }
    return h("text", { style: { fg: textColor } }, rendered);
  }

  if (mode === "code" && syntaxStyle) {
    return h("code", {
      conceal: true,
      content: rendered,
      drawUnstyledText: false,
      fg: textColor,
      filetype: "markdown",
      streaming,
      syntaxStyle,
    });
  }

  return h("text", { style: { fg: textColor } }, rendered);
}
