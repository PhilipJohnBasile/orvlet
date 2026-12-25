// Selected routes for `orvlet music-video` (specs/music-video-assembly.md "Selected routes"): the
// endpoint a person names for shot stills or lyric alignment. A loopback endpoint is a LOCAL route
// (nothing leaves this Mac). Any other endpoint is an EXTERNAL route: https only, and it needs an
// explicit consent record and a request cap before anything is sent. There is no default endpoint,
// no automatic fallback from one route to another, and no retry.

export class RouteError extends Error {}

export interface Route {
  readonly kind: "local" | "external";
  /** Origin and path prefix without a trailing slash, for example `http://127.0.0.1:51234`. */
  readonly baseUrl: string;
  readonly host: string;
  readonly token?: string;
  readonly consent?: { readonly by: string; readonly maxRequests: number };
}

const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

export interface RouteOptions {
  readonly endpoint: string;
  readonly tokenEnv?: string;
  readonly consentBy?: string;
  readonly maxRequests?: number;
  readonly env: NodeJS.ProcessEnv;
  readonly label: string;
}

export function resolveRoute(options: RouteOptions): Route {
  let url: URL;
  try {
    url = new URL(options.endpoint);
  } catch {
    throw new RouteError(`${options.label} endpoint "${options.endpoint}" is not a URL.`);
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new RouteError(`${options.label} endpoint must be http or https.`);
  if (url.username !== "" || url.password !== "" || url.search !== "" || url.hash !== "") {
    throw new RouteError(`${options.label} endpoint must not contain credentials, a query or a fragment; pass the token with a token environment variable.`);
  }
  const base = `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
  let token: string | undefined;
  if (options.tokenEnv !== undefined) {
    token = options.env[options.tokenEnv];
    if (token === undefined || token === "") throw new RouteError(`The environment variable ${options.tokenEnv} named for the ${options.label} token is not set.`);
  }
  const withToken = token === undefined ? {} : { token };
  if (LOOPBACK_HOSTS.has(url.hostname)) {
    return { kind: "local", baseUrl: base, host: url.host, ...withToken };
  }
  if (url.protocol !== "https:") throw new RouteError(`An external ${options.label} route must use https.`);
  const by = options.consentBy?.trim();
  if (by === undefined || by === "") {
    throw new RouteError(
      `${url.host} is not on this Mac, so this is an external route: its prompts would be sent to that provider. Pass --external-consent-by NAME and --max-requests N to consent.`,
    );
  }
  if (options.maxRequests === undefined || !Number.isInteger(options.maxRequests) || options.maxRequests < 1) {
    throw new RouteError("An external route needs --max-requests N (a whole number of at least 1): the cap on requests sent to the provider.");
  }
  return { kind: "external", baseUrl: base, host: url.host, consent: { by, maxRequests: options.maxRequests }, ...withToken };
}

export function authHeaders(route: Route): Record<string, string> {
  return route.token === undefined ? {} : { Authorization: `Bearer ${route.token}` };
}

/** Counts requests against an external route's cap; a local route is not capped. */
export class RequestBudget {
  private used = 0;
  constructor(private readonly route: Route) {}
  take(): void {
    if (this.route.kind === "external") {
      const cap = this.route.consent?.maxRequests ?? 0;
      if (this.used >= cap) throw new RouteError(`The request cap for ${this.route.host} (${cap}) is reached; nothing more was sent.`);
    }
    this.used += 1;
  }
  get count(): number {
    return this.used;
  }
}

export async function describeFailure(response: Response): Promise<string> {
  let detail = "";
  try {
    const text = (await response.text()).slice(0, 2000);
    try {
      const parsed = JSON.parse(text) as { error?: { message?: unknown } | string };
      const error = parsed.error;
      detail = typeof error === "string" ? error : typeof error?.message === "string" ? error.message : text;
    } catch {
      detail = text;
    }
  } catch {
    detail = "";
  }
  return `HTTP ${response.status}${detail.trim() === "" ? "" : `: ${detail.trim().slice(0, 300)}`}`;
}
