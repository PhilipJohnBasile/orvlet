import { timingSafeEqual } from "node:crypto";
import type { Hono } from "hono";

/** Constant-time comparison of a presented secret with the expected one. */
export function secretsEqual(presented: string | undefined | null, expected: string): boolean {
  if (typeof presented !== "string") return false;
  const left = Buffer.from(presented, "utf8");
  const right = Buffer.from(expected, "utf8");
  if (left.length !== right.length) {
    timingSafeEqual(right, right);
    return false;
  }
  return timingSafeEqual(left, right);
}

/** How long the one-time login code stays valid after the server starts. */
export const ONE_TIME_LOGIN_TTL_MS = 2 * 60_000;

/** The token cookie; `Secure` when the request came over HTTPS. */
export function tokenCookie(cookieName: string, token: string, requestUrl: string): string {
  const secure = new URL(requestUrl).protocol === "https:" ? "; Secure" : "";
  return `${cookieName}=${encodeURIComponent(token)}; Path=/; HttpOnly; SameSite=Lax${secure}`;
}

/**
 * The one-time login of the page `orvlet --web` opens (specs/standalone-desktop.md): `/?login=<code>`
 * sets the token cookie once and redirects to `/`; the code is then spent, and it expires two minutes
 * after the server starts, so the browser's command line (visible to `ps`) never holds the token.
 */
export function installOneTimeLogin(
  app: Hono,
  authToken: string,
  code: string,
  cookieName: string,
  options: { ttlMs?: number; now?: () => number } = {},
): void {
  const now = options.now ?? Date.now;
  const expiresAt = now() + (options.ttlMs ?? ONE_TIME_LOGIN_TTL_MS);
  let loginCode: string | undefined = code;
  app.use("*", async (c, next) => {
    const presented = new URL(c.req.url).searchParams.get("login");
    if (presented === null) {
      await next();
      return;
    }
    if (loginCode && now() <= expiresAt && secretsEqual(presented, loginCode)) {
      loginCode = undefined;
      c.header("Set-Cookie", tokenCookie(cookieName, authToken, c.req.url));
      return c.redirect("/", 302);
    }
    return c.json({ error: "Unauthorized" }, 401);
  });
}
