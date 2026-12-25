/**
 * Opens an external URL with opener and referrer isolation. Browsers return `null` for a successful
 * `noopener` open, and also return `null` when a popup blocker refuses it. Since Web cannot tell
 * those outcomes apart, it never reports positive confirmation to consent-gated flows.
 */
export async function openExternalInWeb(
  url: string,
  openWindow: (url: string, target: string, features: string) => unknown,
): Promise<{ opened: false }> {
  try {
    const protocol = new URL(url).protocol;
    if (protocol !== "http:" && protocol !== "https:" && protocol !== "mailto:") {
      return { opened: false };
    }
    openWindow(url, "_blank", "noopener,noreferrer");
  } catch {
    // Web has no trustworthy positive acknowledgment for this isolated browsing context.
  }
  return { opened: false };
}
