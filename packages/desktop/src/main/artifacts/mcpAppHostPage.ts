/**
 * Fixed host page and document-link bootstrap for an MCP App (specs/mcp-apps.md). The host page runs
 * no script (`script-src 'none'`); it only frames the app in a sandboxed iframe without
 * `allow-same-origin`, so the app has an opaque origin. Main's bridge preload, running in this
 * page's isolated world, binds to the first document's bootstrap `MessagePort` and relays JSON-RPC
 * messages.
 */
export const MCP_APP_DOCUMENT_LINK_MARKER = "orvlet-mcp-app-document";

export type PluginSandboxInitialTheme = "light" | "dark";

const META_HEAD_SCAN_LIMIT = 16_384;

function findTagEnd(source: string, start: number): number {
  let quote = "";
  for (let index = start; index < source.length; index += 1) {
    const char = source[index];
    if (quote) {
      if (char === quote) quote = "";
    } else if (char === '"' || char === "'") {
      quote = char;
    } else if (char === ">") {
      return index;
    }
  }
  return -1;
}

function scanMetaTagsInHead(source: string): string[] {
  const slice = source.slice(0, META_HEAD_SCAN_LIMIT);
  const lower = slice.toLowerCase();
  const tags: string[] = [];
  let offset = 0;
  for (;;) {
    const start = lower.indexOf("<meta", offset);
    if (start < 0) break;
    const after = slice[start + 5];
    if (after && !/[\s/>]/u.test(after)) {
      offset = start + 5;
      continue;
    }
    const end = findTagEnd(slice, start + 5);
    if (end < 0) break;
    tags.push(slice.slice(start, end + 1));
    offset = end + 1;
  }
  return tags;
}

function hasStrictInlineStyleCspMeta(html: string): boolean {
  for (const tag of scanMetaTagsInHead(html)) {
    if (
      !/\bhttp-equiv\s*=\s*(?:"content-security-policy"|'content-security-policy'|content-security-policy(?=[\s/>]))/i.test(
        tag,
      )
    ) {
      continue;
    }
    const contentMatch = /\bcontent\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const policy = (contentMatch?.[1] ?? contentMatch?.[2] ?? "").toLowerCase();
    if (!policy) continue;
    const directives = policy.split(";").map((entry) => entry.trim());
    const styleDirective =
      directives.find((entry) => entry.startsWith("style-src-attr ")) ??
      directives.find((entry) => entry.startsWith("style-src "));
    if (
      styleDirective &&
      (styleDirective.includes("'nonce-") ||
        styleDirective.includes("'sha256-") ||
        styleDirective.includes("'sha384-") ||
        styleDirective.includes("'sha512-") ||
        !styleDirective.includes("'unsafe-inline'"))
    ) {
      return true;
    }
  }
  return false;
}

function injectColorSchemeMetaIntoHead(html: string, theme: PluginSandboxInitialTheme): string {
  const existingColorScheme = scanMetaTagsInHead(html).some((tag) =>
    /\bname\s*=\s*(?:"color-scheme"|'color-scheme'|color-scheme(?=[\s/>]))/i.test(tag),
  );
  if (existingColorScheme) return html;
  const slice = html.slice(0, META_HEAD_SCAN_LIMIT);
  const lower = slice.toLowerCase();
  const headStart = lower.indexOf("<head");
  if (headStart < 0) return html;
  const afterHead = slice[headStart + 5];
  if (afterHead && !/[\s>]/u.test(afterHead)) return html;
  const headEnd = findTagEnd(slice, headStart + 5);
  if (headEnd < 0) return html;
  const insertAt = headEnd + 1;
  return `${html.slice(0, insertAt)}<meta name="color-scheme" content="${theme}">${html.slice(insertAt)}`;
}

/**
 * Injects BOTH `data-theme="dark"|"light"` and `color-scheme: dark|light` on a sandboxed plugin
 * or MCP App HTML document before first paint and before the `ui/initialize` handshake completes
 * (row 3318, anti-flash) so themed surfaces, native scrollbars, and form controls never flash.
 *
 * Scans leading document trivia (UTF-8 BOM, whitespace, HTML comments, `<!doctype ...>`) and the
 * opening `<html>` tag in strictly linear time (no regex backtracking DoS on untrusted HTML).
 * Never mutates existing attributes on `<html>` or `<script>`/`<style>` CSP nonces/hashes:
 * when `<html>` already specifies `style` or a `<meta http-equiv="Content-Security-Policy">`
 * restricts inline styles via nonces/hashes, adds `data-theme` on `<html>` and injects a
 * CSP-safe `<meta name="color-scheme" content="dark|light">` into `<head>` instead.
 * Returns HTML fragments without a leading `<html>` tag, unclosed tags, or documents whose root
 * `<html>` already specifies `data-theme` unchanged.
 */
export function injectInitialThemeOnHtml(
  html: string,
  theme: PluginSandboxInitialTheme,
): string {
  const trivia = /\s+|<!doctype[^>]*>/iy;
  let position = html.charCodeAt(0) === 0xfeff ? 1 : 0;
  for (;;) {
    if (html.startsWith("<!--", position)) {
      const end = html.indexOf("-->", position + 4);
      if (end < 0) return html;
      position = end + 3;
      continue;
    }
    trivia.lastIndex = position;
    if (!trivia.test(html)) break;
    position = trivia.lastIndex;
  }
  if (!/^<html[\s>]/i.test(html.slice(position, position + 6))) return html;
  const end = findTagEnd(html, position + "<html".length);
  if (end < 0) return html;
  const attributeNames = html
    .slice(position + "<html".length, end)
    .replace(/"[^"]*"|'[^']*'/g, " ");
  if (/(?:^|[\s/])data-theme(?=[\s=/]|$)/i.test(attributeNames)) return html;
  const hasStyleAttr = /(?:^|[\s/])style(?=[\s=/]|$)/i.test(attributeNames);
  const index = position + "<html".length;
  if (!hasStyleAttr && !hasStrictInlineStyleCspMeta(html)) {
    return `${html.slice(0, index)} data-theme="${theme}" style="color-scheme: ${theme}"${html.slice(index)}`;
  }
  const withDataTheme = `${html.slice(0, index)} data-theme="${theme}"${html.slice(index)}`;
  return injectColorSchemeMetaIntoHead(withDataTheme, theme);
}

export function buildMcpAppHostPage(input: { appPath: string; title: string }): string {
  const title = escapeHtml(input.title).slice(0, 200);
  const src = escapeHtml(input.appPath);
  return [
    "<!doctype html>",
    '<html lang="en"><head><meta charset="utf-8">',
    `<title>${title}</title>`,
    "<style>html,body{margin:0;padding:0;height:100%;background:transparent}",
    "iframe{border:0;display:block;width:100%;height:100%}</style>",
    "</head><body>",
    `<iframe id="orvlet-mcp-app" title="${title}" src="${src}" sandbox="allow-scripts allow-forms" referrerpolicy="no-referrer" allow=""></iframe>`,
    "</body></html>",
  ].join("");
}

/**
 * Prepends a minimal document-bound `MessageChannel` bootstrap into the mounted MCP App HTML.
 * Because `port1` lives exclusively inside the first document's closure, navigating the iframe to
 * another document closes the port so subsequent documents cannot impersonate the mounted app or
 * receive host replies.
 */
export function injectMcpAppDocumentBootstrap(html: string): string {
  const bootstrap =
    `<script>(function(){try{var host=window.parent,ch=new MessageChannel(),own=ch.port1;` +
    `own.onmessage=function(e){var d=e.data;if(!d||typeof d!=="object")return;` +
    `if("alive" in d){own.postMessage({alive:d.alive});return;}` +
    `window.dispatchEvent(new MessageEvent("message",{data:d.message,origin:d.origin,source:host}));};` +
    `host.postMessage({orvletMcpAppDocument:${JSON.stringify(MCP_APP_DOCUMENT_LINK_MARKER)}},"*",[ch.port2]);` +
    `}catch(_e){}})();</script>`;
  const headMatch = /<head(?:\s[^>]*)?>/iu.exec(html);
  if (headMatch) {
    const insertAt = headMatch.index + headMatch[0].length;
    return html.slice(0, insertAt) + bootstrap + html.slice(insertAt);
  }
  const htmlMatch = /<html(?:\s[^>]*)?>/iu.exec(html);
  if (htmlMatch) {
    const insertAt = htmlMatch.index + htmlMatch[0].length;
    return html.slice(0, insertAt) + bootstrap + html.slice(insertAt);
  }
  const doctypeMatch = /^\s*<!doctype[^>]*>/iu.exec(html);
  if (doctypeMatch) {
    const insertAt = doctypeMatch.index + doctypeMatch[0].length;
    return html.slice(0, insertAt) + bootstrap + html.slice(insertAt);
  }
  return bootstrap + html;
}

function escapeHtml(value: string): string {
  return value
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}
