// Content Security Policy for the Orvlet renderer pages (index.html, resource-manager.html).
// See "Renderer security" in specs/standalone-desktop.md. The Vite build writes the policy into every
// HTML entry as a <meta http-equiv="Content-Security-Policy"> tag; tests parse the built file.

/** Scheme of the authorized local media preview protocol (`LOCAL_MEDIA_PREVIEW_SCHEME` in @orvlet/shared). */
export const LOCAL_MEDIA_PREVIEW_CSP_SOURCE = "orvlet-media:";

/**
 * Production policy. What each exception is for:
 * - script-src 'wasm-unsafe-eval': WebAssembly compilation only (Shiki's Oniguruma engine, the
 *   DOCX/XLSX previews). It does not allow eval() or new Function().
 * - style-src 'unsafe-inline': the startup shell, KaTeX, Mermaid, xterm and component libraries
 *   insert <style> elements and style attributes. Styles cannot run script.
 * - img-src https: http:: favicons of embedded browser tabs and remote Markdown images.
 * - data: / blob: / orvlet-media:: generated previews, attachments and authorized local media.
 * - frame-src http://127.0.0.1:* blob: orvlet-media:: local game preview on 127.0.0.1
 *   (specs/game-engine-mode.md) and built-in Chromium PDF previews (specs/macos-native-preview-and-ui-diet.md).
 * - object-src 'self' blob: orvlet-media:: Chromium's built-in PDF viewer plugin for local PDF previews.
 * There are no remote script, style, font, frame, object or connection origins; remote frames and
 * data: scripts/frames/objects remain refused. Model traffic runs in the Host process, not the renderer.
 */
export function buildRendererContentSecurityPolicyDirectives() {
  return {
    "default-src": ["'self'"],
    "script-src": ["'self'", "'wasm-unsafe-eval'"],
    "style-src": ["'self'", "'unsafe-inline'"],
    "img-src": ["'self'", "data:", "blob:", LOCAL_MEDIA_PREVIEW_CSP_SOURCE, "https:", "http:"],
    "media-src": ["'self'", "data:", "blob:", LOCAL_MEDIA_PREVIEW_CSP_SOURCE],
    "font-src": ["'self'", "data:"],
    "connect-src": ["'self'", "data:", "blob:", LOCAL_MEDIA_PREVIEW_CSP_SOURCE],
    "worker-src": ["'self'"],
    // Local game preview loopback server (specs/game-engine-mode.md) and local PDF blob:/orvlet-media:
    // frames (specs/macos-native-preview-and-ui-diet.md). Remote frames and data: remain refused.
    "frame-src": ["http://127.0.0.1:*", "blob:", LOCAL_MEDIA_PREVIEW_CSP_SOURCE],
    // Chromium's built-in PDF viewer plugin requires local blob:/orvlet-media:/self object loading;
    // remote objects and data: remain refused.
    "object-src": ["'self'", "blob:", LOCAL_MEDIA_PREVIEW_CSP_SOURCE],
    "base-uri": ["'none'"],
    "form-action": ["'none'"],
  };
}

/**
 * Development relaxation for the Vite dev server only: the React Refresh preamble and the startup
 * shell are inline module scripts, and HMR uses a WebSocket to the dev server.
 */
export function buildDevelopmentRendererContentSecurityPolicyDirectives(devServerOrigin) {
  const directives = buildRendererContentSecurityPolicyDirectives();
  const origin = new URL(devServerOrigin);
  const webSocketOrigin = `${origin.protocol === "https:" ? "wss:" : "ws:"}//${origin.host}`;
  directives["script-src"] = [...directives["script-src"], "'unsafe-inline'", origin.origin];
  directives["connect-src"] = [...directives["connect-src"], origin.origin, webSocketOrigin];
  return directives;
}

export function serializeContentSecurityPolicy(directives) {
  return Object.entries(directives)
    .map(([name, sources]) => `${name} ${sources.join(" ")}`)
    .join("; ");
}

export function parseContentSecurityPolicy(policy) {
  const directives = {};
  for (const part of policy.split(";")) {
    const tokens = part.trim().split(/\s+/u).filter(Boolean);
    if (tokens.length === 0) continue;
    const [name, ...sources] = tokens;
    directives[name.toLowerCase()] = sources;
  }
  return directives;
}

/** Extracts the policy from a <meta http-equiv="Content-Security-Policy"> tag; null when absent. */
export function readContentSecurityPolicyFromHtml(html) {
  const match = html.match(
    /<meta\s+http-equiv="Content-Security-Policy"\s+content="([^"]+)"\s*\/?>/iu,
  );
  if (!match) return null;
  return match[1]
    .replaceAll("&#39;", "'")
    .replaceAll("&quot;", '"')
    .replaceAll("&lt;", "<")
    .replaceAll("&gt;", ">")
    .replaceAll("&amp;", "&");
}

/** Vite plugin that writes the policy into every HTML entry, first thing in <head>. */
export function rendererContentSecurityPolicyPlugin() {
  let policy = serializeContentSecurityPolicy(buildRendererContentSecurityPolicyDirectives());
  return {
    name: "orvlet:renderer-content-security-policy",
    configResolved(config) {
      if (config.command === "serve") {
        const port = config.server.port ?? 5173;
        const protocol = config.server.https ? "https" : "http";
        policy = serializeContentSecurityPolicy(
          buildDevelopmentRendererContentSecurityPolicyDirectives(
            `${protocol}://localhost:${port}`,
          ),
        );
      }
    },
    transformIndexHtml: {
      order: "pre",
      handler() {
        return [
          {
            tag: "meta",
            attrs: { "http-equiv": "Content-Security-Policy", content: policy },
            injectTo: "head-prepend",
          },
        ];
      },
    },
  };
}
