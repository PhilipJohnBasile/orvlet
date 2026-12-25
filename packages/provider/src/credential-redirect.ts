// Redirect handling for requests that carry provider credentials (specs/credential-pools.md,
// "Redirects"). Fetch removes `Authorization` on a cross-origin redirect but keeps custom key
// headers such as `x-api-key`, `api-key` or `x-goog-api-key`, so an automatically followed redirect
// can hand a key to another origin. Requests are sent with `redirect: "manual"`: a redirect within
// the same origin is followed here with the same headers, and a redirect to another origin is
// refused without sending anything there.

type CredentialFetch = typeof globalThis.fetch;

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const MAX_REDIRECTS = 20;

/** A provider redirected a credentialed request to another origin; nothing was sent there. */
export class CrossOriginCredentialRedirectError extends Error {
  readonly code = "cross_origin_credential_redirect";

  constructor(
    readonly fromOrigin: string,
    readonly targetOrigin: string,
  ) {
    super(
      `The provider at ${fromOrigin} redirected the request to another origin (${targetOrigin}). ` +
        "Orvlet does not follow redirects to another origin because they would forward the API key. " +
        "If the provider moved, change its base URL in Settings.",
    );
    this.name = "CrossOriginCredentialRedirectError";
  }
}

function requestUrlOf(input: Parameters<CredentialFetch>[0]): string {
  if (typeof input === "string") return input;
  return input instanceof URL ? input.href : input.url;
}

function isReplayableBody(body: RequestInit["body"]): boolean {
  return (
    body === undefined ||
    body === null ||
    typeof body === "string" ||
    body instanceof Uint8Array ||
    body instanceof ArrayBuffer ||
    body instanceof URLSearchParams ||
    (typeof Blob !== "undefined" && body instanceof Blob)
  );
}

/**
 * Wraps a fetch so that every request is sent with `redirect: "manual"`. Same-origin redirects
 * (301, 302, 303, 307, 308) are followed with the original headers; 303, and 301/302 after a
 * non-GET request, continue as GET without a body like fetch does. A redirect to another origin
 * (including an https to http downgrade) throws `CrossOriginCredentialRedirectError`.
 */
export function createSameOriginRedirectFetch(fetch: CredentialFetch): CredentialFetch {
  return async (input, init) => {
    // A Request input is cloned before sending so a 307/308 can replay its body.
    const replay = input instanceof Request ? input.clone() : undefined;
    let response = await fetch(input, { ...init, redirect: "manual" });
    let url = requestUrlOf(input);
    let method = (init?.method ?? replay?.method ?? "GET").toUpperCase();
    let dropBody = false;
    for (let redirects = 0; ; redirects += 1) {
      const location = REDIRECT_STATUSES.has(response.status) ? response.headers.get("location") : null;
      if (location === null) return response;
      const from = new URL(url);
      let target: URL;
      try {
        target = new URL(location, from);
      } catch {
        return response;
      }
      await response.body?.cancel().catch(() => undefined);
      if (target.origin !== from.origin) {
        throw new CrossOriginCredentialRedirectError(from.origin, target.origin);
      }
      if (redirects >= MAX_REDIRECTS) {
        throw new Error(`The provider at ${from.origin} redirected the request too many times.`);
      }
      if (response.status === 303 || ((response.status === 301 || response.status === 302) && method === "POST")) {
        if (method !== "GET" && method !== "HEAD") method = "GET";
        dropBody = true;
      } else if (!dropBody && !isReplayableBody(init?.body)) {
        throw new Error(
          `The provider at ${from.origin} redirected a request whose body cannot be sent again.`,
        );
      }
      url = target.href;
      const headers = new Headers(init?.headers ?? replay?.headers);
      if (dropBody) {
        headers.delete("content-type");
        headers.delete("content-length");
      }
      const body = dropBody ? undefined : (init?.body ?? (replay ? await replay.clone().arrayBuffer() : undefined));
      const signal = init?.signal ?? replay?.signal;
      response = await fetch(url, {
        ...init,
        method,
        headers,
        ...(body === undefined || body === null ? { body: null } : { body }),
        ...(signal ? { signal } : {}),
        redirect: "manual",
      });
    }
  };
}
