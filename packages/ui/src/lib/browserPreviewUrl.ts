export const EMBEDDED_BROWSER_SHARED_PARTITION = "persist:orvlet-embedded-browser";

export function usesSharedBrowserProfile(partition: string | undefined, isAgent: boolean): boolean {
  return !isAgent && (!partition || partition === EMBEDDED_BROWSER_SHARED_PARTITION);
}

// The decoder also runs in a guest script, so keep it free of imported or module-level bindings.
/** Decodes a signed `orvlet-local-preview:` URL back to its `file://` URL for display and matching only. */
export function decodeBrowserLocalPreviewUrl(input: string): string {
  try {
    const url = new URL(input);
    if (url.protocol !== "orvlet-local-preview:") return input;
    const [, encodedRoot, ...encodedSegments] = url.pathname.split("/");
    if (!encodedRoot || encodedSegments.length === 0) return input;
    const root = new URL(decodeURIComponent(encodedRoot));
    if (root.protocol !== "file:" || root.host || !root.pathname.endsWith("/")) return input;
    const source = new URL(encodedSegments.join("/"), root);
    if (!source.href.startsWith(root.href)) return input;
    source.search = url.search;
    source.hash = url.hash;
    return source.href;
  } catch {
    return input;
  }
}

/** Never put the signed host in the address bar, tab history, page title or diagnostics. */
export function browserPreviewDisplayUrl(url: string): string {
  if (!/^orvlet-local-preview:/iu.test(url)) return url;
  const decoded = decodeBrowserLocalPreviewUrl(url);
  return decoded.startsWith("file:") ? decoded : "";
}
