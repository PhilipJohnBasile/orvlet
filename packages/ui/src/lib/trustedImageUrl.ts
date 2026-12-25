/** UI Remote images are permitted HTTPS; When failing, the display components return to the local icons. */
export function isTrustedImageUrl(url: string | undefined): url is string {
  return typeof url === "string" && url.startsWith("https://");
}
