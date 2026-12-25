import { fileMentionDestination, type FileMentionMode } from "@orvlet/shared/file-mention-mode";

const LINK_MENTION_MARKDOWN_PATTERN =
  /\[((?:\\.|[^\\\]])*)\]\((?:<((?:\\.|[^>])*?)>|((?:\\.|[^)])*))\)/g;
const INLINE_MENTION_TOKEN_PATTERN =
  /(^|\s)(\$(?!\d)[a-zA-Z0-9._-]+|\/[a-zA-Z0-9._-]+(?::[a-zA-Z0-9._-]+)?|@[a-zA-Z0-9._-]+|#sess_[a-zA-Z0-9._-]+)(?=$|\s)/g;

function escapeMarkdownLabel(label: string): string {
  return label.replaceAll("\\", "\\\\").replaceAll("[", "\\[").replaceAll("]", "\\]");
}

function escapeMarkdownDestination(destination: string): string {
  return destination.replaceAll("\\", "\\\\").replaceAll(">", "\\>");
}

function unescapeMarkdownText(text: string): string {
  let result = "";

  for (let index = 0; index < text.length; index += 1) {
    if (text[index] === "\\" && index + 1 < text.length) {
      result += text[index + 1];
      index += 1;
      continue;
    }

    result += text[index];
  }

  return result;
}

function normalizeMarkdownDestination(destination: string): string {
  if (
    destination.startsWith("/") ||
    destination.startsWith("./") ||
    destination.startsWith("../") ||
    destination.startsWith("#") ||
    /^[a-zA-Z][a-zA-Z\d+.-]*:/.test(destination)
  ) {
    return destination;
  }

  // Streamdown/rehype-harden treats the bare path `foo/bar.ts` as a custom protocol `foo:`,
  // A user's file reference in the message will be rendered as `[blocked]`. It is normalized to `./foo/bar.ts`,
  // This makes it clearly a relative route link, preserving Markdown while still displaying normally through security checks.
  return `./${destination}`;
}

function normalizeFileMentionRelativePath(
  relativePath: string,
  kind: "file" | "directory",
): string {
  const trimmedRelativePath = relativePath.trim();
  if (kind === "directory") {
    return `${trimmedRelativePath.replace(/[\\/]+$/, "")}/`;
  }

  return trimmedRelativePath;
}

export function buildFileMentionMarkdown(
  relativePath: string,
  label: string,
  kind: "file" | "directory" = "file",
  mode: FileMentionMode = "path",
): string {
  const normalizedRelativePath = normalizeFileMentionRelativePath(relativePath, kind);
  // Contents and summary modes (specs/file-mention-modes.md): the runtime reads the file at turn start.
  const modeDestination = kind === "file" ? fileMentionDestination(normalizedRelativePath, mode) : undefined;
  if (modeDestination) return `[${escapeMarkdownLabel(label)}](${escapeMarkdownDestination(modeDestination)})`;
  return `[${escapeMarkdownLabel(label)}](${escapeMarkdownDestination(normalizeMarkdownDestination(normalizedRelativePath))})`;
}

export function buildSkillMentionMarkdown(label: string, skillPath?: string): string {
  if (!skillPath) {
    return `$${label}`;
  }

  return `[${escapeMarkdownLabel(`$${label}`)}](${escapeMarkdownDestination(normalizeMarkdownDestination(skillPath))})`;
}

export function buildSubagentMentionMarkdown(label: string): string {
  return `@${label}`;
}

export function buildSessionMentionMarkdown(sessionId: string, label?: string): string {
  const trimmedLabel = label?.trim();
  if (!trimmedLabel || trimmedLabel === sessionId) {
    return `#${sessionId}`;
  }
  return `[${escapeMarkdownLabel(`#${trimmedLabel}`)}](#${escapeMarkdownDestination(sessionId)})`;
}

/**
 * MCP resource mention (specs/mcp-resources.md): `[@server:name](mcp-resource://server/<uri>)`,
 * the URI percent-encoded as one path segment. The runtime reads it with ReadMcpResource.
 */
export function buildMcpResourceMentionMarkdown(server: string, name: string, uri: string): string {
  return `[${escapeMarkdownLabel(`@${server}:${name}`)}](mcp-resource://${encodeURIComponent(server)}/${encodeURIComponent(uri)})`;
}

// Plugin citated canonical Persistence carrier:
// `[@Label](plugin://stable-id)`. Identity is only the destination; label is only for display.
export function buildPluginMentionMarkdown(label: string, pluginId: string): string {
  return `[${escapeMarkdownLabel(`@${label}`)}](plugin://${escapeMarkdownDestination(pluginId)})`;
}

type MentionTextPart =
  | { type: "text"; text: string }
  | { type: "file"; label: string }
  | { type: "directory"; label: string }
  | { type: "skill"; label: string }
  | { type: "command"; label: string }
  | { type: "subagent"; label: string }
  | { type: "session"; label: string }
  | { type: "plugin"; label: string; pluginId?: string }
  /** `@diff` and MCP resource links (specs/composer-context-references.md). */
  | { type: "context"; label: string }
  /** A quoted reply's link back to its row (specs/composer-v508-draft-history-quote-paste.md). */
  | { type: "quote"; label: string; sessionId: string; rowId: number };

const QUOTE_DESTINATION_PATTERN = /^task:\/\/([A-Za-z0-9_-]{1,200})#row-(\d{1,12})$/u;

const PLUGIN_STABLE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]*@[A-Za-z0-9][A-Za-z0-9._-]*$/;

function parsePluginStableId(destination: string): string | undefined {
  if (!destination.startsWith("plugin://")) return undefined;
  const candidate = destination.slice("plugin://".length);
  return candidate.length <= 256 && PLUGIN_STABLE_ID_PATTERN.test(candidate)
    ? candidate
    : undefined;
}

/**
 * to the skills slug (as code-review)Formated to chat air bubble readable title ( Code Review).
 * It has been returned as the original when the phrase contains space, to avoid damaging the user customized display name.
 */
export function formatSkillMentionDisplayLabel(label: string): string {
  const t = label.trim();
  if (!t) {
    return label;
  }
  if (t.includes(" ") && !t.includes("-") && !t.includes("_")) {
    return t;
  }
  const words = t.split(/[-_]/).filter(Boolean);
  if (words.length === 0) {
    return label;
  }
  return words.map((word) => word.charAt(0).toUpperCase() + word.slice(1).toLowerCase()).join(" ");
}

function isDirectoryMentionDestination(destination: string): boolean {
  return /[\\/]$/.test(destination);
}

function parseInlineMentionTokens(segment: string): MentionTextPart[] {
  const parts: MentionTextPart[] = [];
  INLINE_MENTION_TOKEN_PATTERN.lastIndex = 0;
  let cursor = 0;

  for (const match of segment.matchAll(INLINE_MENTION_TOKEN_PATTERN)) {
    const prefix = match[1] ?? "";
    const token = match[2] ?? "";
    if (!token) {
      continue;
    }
    const matchStart = match.index ?? 0;
    const tokenStart = matchStart + prefix.length;
    if (tokenStart > cursor) {
      parts.push({
        type: "text",
        text: segment.slice(cursor, tokenStart),
      });
    }
    if (token.startsWith("$")) {
      parts.push({ type: "skill", label: token.slice(1) });
    } else if (token.startsWith("/")) {
      parts.push({ type: "command", label: token.slice(1) });
    } else if (token === "@diff" || token === "@diagnostics") {
      parts.push({ type: "context", label: token.slice(1) });
    } else if (token.startsWith("@")) {
      parts.push({ type: "subagent", label: token.slice(1) });
    } else if (token.startsWith("#")) {
      parts.push({ type: "session", label: token.slice(1) });
    } else {
      parts.push({ type: "text", text: token });
    }
    cursor = tokenStart + token.length;
  }

  if (cursor < segment.length) {
    parts.push({ type: "text", text: segment.slice(cursor) });
  }

  return parts;
}

export function parseMentionMarkdown(content: string): MentionTextPart[] {
  const parts: MentionTextPart[] = [];
  LINK_MENTION_MARKDOWN_PATTERN.lastIndex = 0;
  let cursor = 0;

  for (const match of content.matchAll(LINK_MENTION_MARKDOWN_PATTERN)) {
    const fullMatch = match[0] ?? "";
    const label = match[1] ? unescapeMarkdownText(match[1]) : "";
    const destination = match[2] ?? match[3] ?? "";
    const matchStart = match.index ?? 0;
    if (matchStart > cursor) {
      parts.push(...parseInlineMentionTokens(content.slice(cursor, matchStart)));
    }
    if (destination.startsWith("mcp-resource://")) {
      parts.push({ type: "context", label: label.startsWith("@") ? label.slice(1) : label });
    } else if (/^https:\/\/[^/\s]+\/[^/\s]+\/[^/\s]+\/pull\/\d+$/u.test(destination) && label.startsWith("#")) {
      // Row 3140: a pull request chip from the `#` picker.
      parts.push({ type: "context", label });
    } else if (/^#sess_[a-zA-Z0-9._-]+$/.test(destination)) {
      parts.push({ type: "session", label: label.startsWith("#") ? label.slice(1) : label });
    } else if (destination.startsWith("plugin://")) {
      // Plugin Reference links can never fall into file Branch or being processed by external chains;
      // Only after delivery label, The source lost stable ID, It can only be fixed to display the bottom icon.
      // This is legally retained destination Identity is confessed UI and Session catalog Unlawful objectives remained
      // display-only, not to do label to guess, percent decode or canonical to rewrite.
      const pluginId = parsePluginStableId(destination);
      parts.push({
        type: "plugin",
        label: label.startsWith("@") ? label.slice(1) : label,
        ...(pluginId ? { pluginId } : {}),
      });
    } else if (QUOTE_DESTINATION_PATTERN.test(destination)) {
      const [, sessionId = "", rowId = "0"] = QUOTE_DESTINATION_PATTERN.exec(destination) ?? [];
      parts.push({ type: "quote", label, sessionId, rowId: Number(rowId) });
    } else if (label.startsWith("$")) {
      parts.push({ type: "skill", label: label.slice(1) });
    } else if (isDirectoryMentionDestination(destination)) {
      // directory mention Only as usual file Recovered, the news is not available folder the word,
      // So the folder candidate in the bubble will continue to appear as a ordinary file icon. here based on the link target to restore the directory type at the sliding end.
      parts.push({ type: "directory", label: label.startsWith("@") ? label.slice(1) : label });
    } else {
      parts.push({ type: "file", label: label.startsWith("@") ? label.slice(1) : label });
    }
    cursor = matchStart + fullMatch.length;
  }

  if (cursor < content.length) {
    parts.push(...parseInlineMentionTokens(content.slice(cursor)));
  }

  return parts;
}
