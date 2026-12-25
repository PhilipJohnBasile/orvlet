// Terminal rendering of transcript Markdown extras (specs/tui.md, "Diagrams, math and links"):
// Mermaid fences become text drawings (or their source with a notice), display math becomes
// Unicode text and task-list checkboxes become ☐/☑. Pure; applied before the Markdown renderer.
// Link admission is enforced against parsed tokens by MarkdownText before native OSC 8 rendering.
import { admittedGraphicalSource, TUI_RASTER_LIMITS, type TuiRasterKind } from "./app-markdown-raster.js";
import { visibleTerminalControls } from "./app-markdown-links.js";
import { latexToTerminalText } from "./app-markdown-math.js";
import { mermaidKind, mermaidToText } from "./app-markdown-mermaid.js";
import { tableAsRecords } from "./app-markdown-tables.js";

const FENCE_OPEN = /^(\s{0,3})(`{3,}|~{3,})\s*([\w+-]*)\s*$/u;

/** A text block the Markdown renderer shows verbatim, with a fence longer than any inside it. */
function textBlock(body: string, language = "text"): string {
  let longest = 2;
  for (const match of body.matchAll(/`+/gu)) longest = Math.max(longest, match[0].length);
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${body}\n${fence}`;
}

function renderMermaid(source: string): string {
  const drawn = mermaidToText(source);
  if (drawn !== undefined) return `Diagram (Mermaid, drawn as text):\n${textBlock(drawn)}`;
  return `Mermaid ${mermaidKind(source)}: not drawn in the terminal. Source:\n${textBlock(source)}`;
}

function renderMath(source: string): string {
  const rendered = latexToTerminalText(source.trim());
  return rendered !== undefined ? textBlock(rendered)
    : `Math (source; unsupported or exceeds terminal limits):\n${textBlock(source.trim())}`;
}

/** Reuse the ordinary semantic preparation when a graphical projection is unavailable. */
export function prepareTerminalGraphicalFallback(kind: TuiRasterKind, source: string): string {
  const visible = visibleTerminalControls(source);
  return kind === "mermaid" ? renderMermaid(visible) : renderMath(visible);
}

const BARE_URL = /(^|[\s(])(https?:\/\/[^\s<>()`]*[^\s<>()`.,;:!?'"])/gu;

/**
 * Bare URLs become autolinks (`<https://…>`) so the renderer marks them for OSC 8 like Markdown
 * links. Inline code spans and URLs already inside a link are left alone.
 */
function autolinkBareUrls(line: string): string {
  if (!line.includes("://")) return line;
  return line
    .split(/(`+[^`]*`+)/u)
    .map((segment) =>
      segment.startsWith("`")
        ? segment
        : segment.replace(BARE_URL, (match, lead: string, url: string, offset: number, whole: string) =>
            lead === "(" && whole[offset - 1] === "]" ? match : `${lead}<${url}>`,
          ),
    )
    .join("");
}

function convertCheckbox(line: string): string {
  return autolinkBareUrls(line).replace(/^(\s*(?:[-*+]|\d+[.)])\s+)\[( |x|X)\](?=\s)/u, (_match, bullet: string, mark: string) =>
    `${bullet}${mark === " " ? "☐" : "☑"}`,
  );
}

function findClosingLine(lines: string[], after: number, matches: (line: string) => boolean): number {
  for (let at = after + 1; at < lines.length; at += 1) if (matches(lines[at]!)) return at;
  return -1;
}

/**
 * Rewrites Mermaid fences, `$$…$$` / `\[…\]` display math and task-list checkboxes for the terminal.
 * Other code fences and inline text are untouched. An unterminated fence or math block (a response
 * still streaming) is left as written until it is closed.
 */
export function prepareTerminalMarkdown(
  content: string,
  options: { graphics?: boolean; /** Columns available to the text; a wider table is drawn as records (row 1807). */ width?: number } = {},
): string {
  const prefix = content.slice(0, TUI_RASTER_LIMITS.previewBytes);
  const bytes = new TextEncoder().encode(prefix);
  const truncated = prefix.length < content.length || bytes.byteLength > TUI_RASTER_LIMITS.previewBytes;
  content = visibleTerminalControls(truncated
    ? new TextDecoder().decode(bytes.subarray(0, TUI_RASTER_LIMITS.previewBytes)) : content);
  if (truncated) content += "\n[Terminal preview truncated; full content remains in the transcript.]";
  const tableWidth = options.width !== undefined && options.width > 0 ? options.width : undefined;
  if (!/```|~~~|\$\$|\\\[|\[[ xX]\]|:\/\//u.test(content) && !(tableWidth && content.includes("|"))) return content;
  const lines = content.split("\n");
  const out: string[] = [];
  let index = 0;
  while (index < lines.length) {
    const line = lines[index]!;
    const fence = FENCE_OPEN.exec(line);
    if (fence) {
      const marker = fence[2]!;
      const close = findClosingLine(lines, index, (candidate) => {
        const closing = candidate.trimEnd().replace(/^ {0,3}/u, "");
        return closing.length >= marker.length && [...closing].every((char) => char === marker[0]);
      });
      if (close === -1) {
        out.push(lines.slice(index).join("\n"));
        break;
      }
      const body = lines.slice(index + 1, close).join("\n");
      out.push(fence[3]?.toLowerCase() === "mermaid"
        ? options.graphics && admittedGraphicalSource("mermaid", body)
          ? lines.slice(index, close + 1).join("\n") : renderMermaid(body)
        : lines.slice(index, close + 1).join("\n"));
      index = close + 1;
      continue;
    }
    const trimmed = line.trim();
    const single = /^\$\$(.+)\$\$$/u.exec(trimmed) ?? /^\\\[(.+)\\\]$/u.exec(trimmed);
    if (single) {
      out.push(options.graphics && admittedGraphicalSource("display-math", single[1]!)
        ? textBlock(single[1]!, "orvlet-display-math") : renderMath(single[1]!));
      index += 1;
      continue;
    }
    if (trimmed === "$$" || trimmed === "\\[") {
      const closing = trimmed === "$$" ? "$$" : "\\]";
      const close = findClosingLine(lines, index, (candidate) => candidate.trim() === closing);
      if (close === -1) {
        out.push(lines.slice(index).join("\n"));
        break;
      }
      const body = lines.slice(index + 1, close).join("\n");
      out.push(options.graphics && admittedGraphicalSource("display-math", body)
        ? textBlock(body, "orvlet-display-math") : renderMath(body));
      index = close + 1;
      continue;
    }
    if (tableWidth) {
      const table = tableAsRecords(lines, index, tableWidth);
      if (table) {
        out.push(autolinkBareUrls(table.text));
        index = table.next;
        continue;
      }
    }
    out.push(convertCheckbox(line));
    index += 1;
  }
  return out.join("\n");
}

/** Marked may produce code tokens for unfinished fences; only explicit closure is graphical. */
export function completedGraphicalToken(token: { type: string; raw: string; lang?: string; text?: string }): { kind: TuiRasterKind; source: string } | undefined {
  if (token.type !== "code" || typeof token.text !== "string") return undefined;
  const kind = token.lang?.toLowerCase() === "mermaid" ? "mermaid"
    : token.lang === "orvlet-display-math" ? "display-math" : undefined;
  if (!kind || !admittedGraphicalSource(kind, token.text)) return undefined;
  const lines = token.raw.trimEnd().split("\n");
  const opening = FENCE_OPEN.exec(lines[0] ?? "");
  if (!opening || lines.length < 3) return undefined;
  const marker = opening[2]!;
  const closing = lines.at(-1)!.replace(/^ {0,3}/u, "");
  if (closing.length < marker.length || ![...closing].every((char) => char === marker[0])) return undefined;
  return { kind, source: token.text };
}
