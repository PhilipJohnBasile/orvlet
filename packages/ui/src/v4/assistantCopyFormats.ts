// Copy variants of an assistant turn (specs/conversation-actions.md "Copying an assistant turn").
// Pure string transforms; the image variant lives in assistantCopyImage.ts.

export type AssistantCopyFormat = "plain" | "markdown" | "quote" | "image";

const FENCE_PATTERN = /^\s{0,3}(```|~~~)/;

/** Removes inline markdown (links, code, emphasis, strikethrough) from one line. */
export function stripInlineMarkdown(line: string): string {
  return (
    line
      // Images keep their alt text, links keep their text.
      .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
      .replace(/\[([^\]]+)\]\([^)]*\)/g, "$1")
      // Autolinks keep the URL.
      .replace(/<(https?:\/\/[^>\s]+)>/g, "$1")
      // Inline code keeps its content.
      .replace(/`([^`]+)`/g, "$1")
      // Emphasis markers (bold before italic), strikethrough.
      .replace(/(\*\*|__)(?=\S)([\s\S]*?\S)\1/g, "$2")
      .replace(/(^|[^\w*])\*(?=\S)([^*\n]*?\S)\*(?!\w)/g, "$1$2")
      .replace(/(^|[^\w_])_(?=\S)([^_\n]*?\S)_(?!\w)/g, "$1$2")
      .replace(/~~(?=\S)([\s\S]*?\S)~~/g, "$1")
  );
}

/** Markdown → plain text: syntax removed, code content and list markers kept. */
export function markdownToPlainText(markdown: string): string {
  const output: string[] = [];
  let inFence = false;
  for (const rawLine of markdown.replace(/\r\n?/g, "\n").split("\n")) {
    if (FENCE_PATTERN.test(rawLine)) {
      inFence = !inFence;
      continue;
    }
    if (inFence) {
      output.push(rawLine);
      continue;
    }
    // Horizontal rules and table separator rows carry no text.
    if (/^\s{0,3}([-*_])(\s*\1){2,}\s*$/.test(rawLine)) continue;
    if (/^\s*\|?\s*:?-{3,}:?\s*(\|\s*:?-{3,}:?\s*)*\|?\s*$/.test(rawLine)) continue;
    let line = rawLine
      .replace(/^\s{0,3}#{1,6}\s+/, "")
      .replace(/\s+#+\s*$/, "")
      .replace(/^(\s*)>\s?/, "$1");
    // Table rows become tab-separated cells.
    if (/^\s*\|.*\|\s*$/.test(line)) {
      line = line
        .trim()
        .replace(/^\||\|$/g, "")
        .split("|")
        .map((cell) => cell.trim())
        .join("\t");
    }
    // Task list checkboxes read as plain bullets.
    line = line.replace(/^(\s*[-*+]\s+)\[[ xX]\]\s+/, "$1");
    output.push(stripInlineMarkdown(line));
  }
  return output
    .join("\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}

/** Markdown as a block quote: every line prefixed with "> " (empty lines with ">"). */
export function markdownToQuote(markdown: string): string {
  return markdown
    .replace(/\r\n?/g, "\n")
    .trim()
    .split("\n")
    .map((line) => (line.trim().length === 0 ? ">" : `> ${line}`))
    .join("\n");
}

export function formatAssistantCopyText(
  markdown: string,
  format: Exclude<AssistantCopyFormat, "image">,
): string {
  switch (format) {
    case "plain":
      return markdownToPlainText(markdown);
    case "quote":
      return markdownToQuote(markdown);
    case "markdown":
      return markdown;
  }
}
