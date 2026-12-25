const isControl = (code: number): boolean => code < 32 || (code >= 127 && code <= 159);

/** Pure presentation boundary; never pass transcript control bytes to the terminal. */
export function visibleTerminalControls(text: string): string {
  return Array.from(text, (char) => {
    const code = char.charCodeAt(0);
    return isControl(code) && ![9, 10, 13].includes(code)
      ? `[U+${code.toString(16).toUpperCase().padStart(4, "0")}]` : char;
  }).join("");
}

export function safeTerminalLink(href: string): boolean {
  if (href.length > 2048 || !/^https?:\/\//iu.test(href)
    || Array.from(href).some((char) => isControl(char.charCodeAt(0)))
    || /[\s\\]|%[01][0-9a-f]|%7f|%[89][0-9a-f]|\[U\+/iu.test(href)) return false;
  try {
    const url = new URL(href);
    return Boolean(url.hostname) && !url.username && !url.password;
  } catch { return false; }
}

type LinkedChunk = { text: string; link?: { url: string } };

/**
 * Last gate before native OSC 8 metadata: whatever render path produced a chunk (including OpenTUI
 * re-rendering a block with its default renderer), its link is dropped unless the destination is a
 * safe absolute HTTP(S) URL. Autolink destinations are unwrapped from their angle-bracket delimiters
 * so a terminal click opens the URL itself.
 */
export function sanitizeTerminalLinkChunks<T extends LinkedChunk>(chunks: T[]): T[] {
  for (const chunk of chunks) {
    if (!chunk.link) continue;
    const raw = chunk.link.url;
    const url = raw.startsWith("<") && raw.endsWith(">") ? raw.slice(1, -1) : raw;
    if (safeTerminalLink(url)) chunk.link = { ...chunk.link, url };
    else delete chunk.link;
  }
  return chunks;
}

/** Inspect the renderer's parsed tokens, including reference links, table cells and images. */
export function hasUnsafeTerminalLink(token: unknown): boolean {
  const pending: unknown[] = [token];
  const seen = new Set<object>();
  while (pending.length) {
    const value = pending.pop();
    if (!value || typeof value !== "object" || seen.has(value)) continue;
    seen.add(value);
    if (seen.size > 20_000) return true;
    for (const [key, child] of Object.entries(value)) {
      if (key === "href" && typeof child === "string" && !safeTerminalLink(child)) return true;
      if (child && typeof child === "object") pending.push(child);
    }
  }
  return false;
}
