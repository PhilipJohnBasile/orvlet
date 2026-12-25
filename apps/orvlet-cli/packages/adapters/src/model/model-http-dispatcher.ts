import { Agent, fetch as undiciFetch } from "undici";

type ModelFetch = typeof globalThis.fetch;

/**
 * Transport timeouts for direct (non-proxied) model requests.
 *
 * Node's built-in fetch gives up after 300 s without response headers, or 300 s between body
 * chunks. A local runtime can legitimately stay silent longer than that while it processes a
 * large prompt (some servers send no headers until the first token), so those limits would abort
 * a healthy request and the retry would restart the prompt processing from scratch. Both are
 * disabled here; the model stream idle timeout (`modelStream.idleTimeoutMs`, 10 minutes by
 * default) and the caller's abort signal decide when a request has stalled. The connect timeout
 * keeps undici's default, so an unreachable endpoint still fails quickly.
 */
export const MODEL_HTTP_DISPATCHER_TIMEOUTS = Object.freeze({
  headersTimeout: 0,
  bodyTimeout: 0,
});

export interface ModelDirectFetchOptions {
  /** Overrides for tests; production uses MODEL_HTTP_DISPATCHER_TIMEOUTS. */
  headersTimeout?: number;
  bodyTimeout?: number;
}

let sharedModelDispatcher: Agent | undefined;

function getSharedModelDispatcher(): Agent {
  sharedModelDispatcher ??= new Agent({ ...MODEL_HTTP_DISPATCHER_TIMEOUTS });
  return sharedModelDispatcher;
}

type UndiciFetchInput = Parameters<typeof undiciFetch>[0];
type UndiciFetchInit = NonNullable<Parameters<typeof undiciFetch>[1]>;

/**
 * Unpacks a global `Request` (built by a wrapper such as the prompt-cache or option-map fetch) into
 * its URL and request options. The package fetch only recognises its own `Request` class and would
 * otherwise read the object as the URL "[object Request]". Options passed alongside it win, and an
 * abort from either signal cancels the request.
 */
export function toUndiciArguments(
  input: Parameters<ModelFetch>[0],
  init: RequestInit | undefined,
): [UndiciFetchInput, UndiciFetchInit] {
  if (!(typeof Request === "function" && input instanceof Request)) {
    return [input as UndiciFetchInput, { ...(init as UndiciFetchInit) }];
  }
  const signals = [input.signal, init?.signal].filter((signal): signal is AbortSignal => !!signal);
  const fromRequest: RequestInit & { duplex?: "half" } = {
    method: input.method,
    headers: input.headers,
    redirect: input.redirect,
    keepalive: input.keepalive,
    ...(input.body ? { body: input.body, duplex: "half" } : {}),
  };
  const merged = { ...fromRequest, ...init } as RequestInit & { duplex?: "half" };
  if (merged.body instanceof ReadableStream) merged.duplex = "half";
  if (signals.length > 0) merged.signal = signals.length === 1 ? signals[0] : AbortSignal.any(signals);
  return [input.url, merged as UndiciFetchInit];
}

/**
 * The fetch used for direct model requests: the `undici` package's own fetch with a dedicated
 * Agent from the same package. Proxy and custom-CA requests do not come through here;
 * `createNetworkProxyFetch` sends those over node:http(s) agents, which have no headers/body
 * timeout of their own.
 *
 * Root cause of the lost-headers bug: this used to pass the package Agent as the `dispatcher` of
 * Node's global fetch. Node bundles its own undici, and a dispatcher only works with the fetch of
 * the same undici major. On Node 26 (bundled undici 8) a package undici 7 Agent returned the right
 * status and body with every response header missing (content-type, retry-after, x-request-id,
 * rate-limit headers); a package undici 8 Agent instead makes Node 22 and 24 fail with "fetch
 * failed". Using the package's own fetch keeps fetch and dispatcher from one undici on every Node
 * version (specs/provider-neutral-models.md, Response timeout).
 */
export function createModelDirectFetch(options: ModelDirectFetchOptions = {}): ModelFetch {
  const dispatcher =
    options.headersTimeout === undefined && options.bodyTimeout === undefined
      ? getSharedModelDispatcher()
      : new Agent({
          headersTimeout: options.headersTimeout ?? MODEL_HTTP_DISPATCHER_TIMEOUTS.headersTimeout,
          bodyTimeout: options.bodyTimeout ?? MODEL_HTTP_DISPATCHER_TIMEOUTS.bodyTimeout,
        });
  return async (input, init) => {
    const [url, requestInit] = toUndiciArguments(input, init);
    const response = await undiciFetch(url, { ...requestInit, dispatcher });
    return response as unknown as Response;
  };
}
