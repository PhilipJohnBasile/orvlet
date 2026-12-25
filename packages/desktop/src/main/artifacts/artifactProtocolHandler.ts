import type { ArtifactMountStore } from "./artifactMountStore.js";
import { buildArtifactResponseHeaders } from "./artifactSandboxPolicy.js";
import {
  injectInitialThemeOnHtml,
  type PluginSandboxInitialTheme,
} from "./mcpAppHostPage.js";

export interface ArtifactProtocolHandlerOptions {
  /**
   * Resolves the current application theme (`"light"` | `"dark"`) when serving sandboxed plugin
   * surface and MCP App HTML documents so `data-theme` is present on `<html>` before first paint.
   */
  resolveInitialTheme?: () => PluginSandboxInitialTheme;
}

/**
 * `protocol.handle` body for `orvlet-artifact:` in the artifact partition. Only GET/HEAD of a mounted
 * file inside its version directory succeeds; everything else is a bare 404/405 without detail.
 */
export function createArtifactProtocolHandler(
  store: Pick<ArtifactMountStore, "openResponse">,
  options?: ArtifactProtocolHandlerOptions,
) {
  return async (request: { url: string; method?: string }): Promise<Response> => {
    const method = (request.method ?? "GET").toUpperCase();
    if (method !== "GET" && method !== "HEAD") {
      return new Response(null, { status: 405, headers: { "Cache-Control": "no-store" } });
    }
    const file = await store.openResponse(request.url, method === "HEAD");
    if (!file) {
      return new Response("Not found", {
        status: 404,
        headers: { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" },
      });
    }
    const headers = buildArtifactResponseHeaders({
      mediaType: file.mediaType,
      mode: file.mode,
      approvedCdnUrls: file.approvedCdnUrls,
    });
    if (
      method !== "HEAD" &&
      file.body !== null &&
      file.mode === "mcp-app" &&
      file.mediaType.toLowerCase().startsWith("text/html") &&
      options?.resolveInitialTheme
    ) {
      const rawHtml = await new Response(file.body).text();
      const themedHtml = injectInitialThemeOnHtml(rawHtml, options.resolveInitialTheme());
      return new Response(themedHtml, {
        status: 200,
        headers,
      });
    }
    return new Response(file.body, {
      status: 200,
      headers,
    });
  };
}
