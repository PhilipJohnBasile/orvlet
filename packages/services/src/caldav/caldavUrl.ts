// CalDAV URL and origin policy (specs/caldav-calendar-accounts.md, "Transport and URL safety"):
// https everywhere except a loopback/private http endpoint, no credentials in URLs, and server
// hrefs only on the account's own origin.
import { isPrivateNetworkHost } from "@orvlet/shared";
import { CalDavError } from "./caldavErrors.js";

export function parseCalDavAccountUrl(raw: string): URL {
  let url: URL;
  try {
    url = new URL(raw.trim());
  } catch {
    throw new CalDavError("invalid", "Enter a valid CalDAV address.");
  }
  if (url.username || url.password || url.hash) {
    throw new CalDavError(
      "invalid",
      "A CalDAV address cannot carry a user name, password or fragment.",
    );
  }
  const privateHttp = url.protocol === "http:" && isPrivateNetworkHost(url.hostname);
  if (url.protocol !== "https:" && !privateHttp) {
    throw new CalDavError(
      "invalid",
      "Use an https:// CalDAV address; plain http:// is allowed only on this Mac or a private network.",
    );
  }
  return url;
}

export function sameCalDavOrigin(base: URL, candidate: URL): boolean {
  return base.protocol === candidate.protocol && base.host === candidate.host;
}

/** Resolves a server-provided href against the account URL and refuses another origin. */
export function resolveCalDavHref(base: URL, raw: string): URL {
  const value = raw.trim();
  if (!value || /[\u0000-\u001f\u007f]/u.test(value))
    throw new CalDavError("malformed", "The server returned an unusable calendar address.");
  let url: URL;
  try {
    url = new URL(value, base);
  } catch {
    throw new CalDavError("malformed", "The server returned an unusable calendar address.");
  }
  if (url.username || url.password || url.hash || !sameCalDavOrigin(base, url)) {
    throw new CalDavError(
      "malformed",
      "The server returned a calendar address on another origin; it was refused.",
    );
  }
  return url;
}

export function calDavBasicAuthorization(username: string, password: string): string | undefined {
  if (!username) return undefined;
  return `Basic ${Buffer.from(`${username}:${password}`, "utf8").toString("base64")}`;
}
