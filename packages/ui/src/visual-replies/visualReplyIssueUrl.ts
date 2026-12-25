export function isVisualReplyIssueUrl(value: string): boolean {
  const url = URL.parse(value);
  if (!url || url.protocol !== "https:" || url.username || url.password || url.port) return false;
  if (url.hostname === "github.com") {
    return /^\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*\/?$/u.test(url.pathname);
  }
  return url.hostname === "linear.app" &&
    /^\/[\w-]+\/issue\/[a-z][a-z0-9]*-\d+(?:\/[\w%-]+)?\/?$/iu.test(url.pathname);
}
