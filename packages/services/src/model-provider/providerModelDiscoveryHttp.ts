/** HTTP and parsing helpers for provider model discovery; see providerModelDiscovery.ts. */
import {
  createSameOriginRedirectFetch,
  CrossOriginCredentialRedirectError,
  isLocalNetworkHost,
} from "@orvlet/provider";
import {
  ProviderModelDiscoveryError,
  type DiscoveredModel,
  type ProviderModelDiscoveryInput,
} from "./providerModelDiscoveryTypes.js";

const ANTHROPIC_VERSION = "2023-06-01";

export { isLocalNetworkHost };

/* ---------------------------------------------------------------- HTTP */

export interface Http {
  getJson(url: URL, auth: "bearer" | "anthropic"): Promise<unknown>;
  tryGetJson(url: URL): Promise<unknown>;
  tryPostJson(url: URL, body: unknown): Promise<unknown>;
}

export function createHttp(input: ProviderModelDiscoveryInput, defaultTimeoutMs: number): Http {
  // Discovery requests carry the provider's key; redirects are followed only within the same
  // origin (specs/credential-pools.md, "Redirects").
  const fetchImpl = createSameOriginRedirectFetch(input.fetchImpl ?? globalThis.fetch);
  const timeoutMs = input.timeoutMs ?? defaultTimeoutMs;
  const request = async (
    url: URL,
    init: { method: "GET" | "POST"; auth: "bearer" | "anthropic"; body?: unknown },
  ): Promise<Response> => {
    const headers = new Headers({ accept: "application/json" });
    if (init.auth === "anthropic") {
      headers.set("anthropic-version", ANTHROPIC_VERSION);
      if (input.apiKey) headers.set("x-api-key", input.apiKey);
    } else if (input.apiKey) {
      headers.set("authorization", `Bearer ${input.apiKey}`);
    }
    for (const [key, value] of Object.entries(input.headers ?? {})) headers.set(key, value);
    if (init.body !== undefined) headers.set("content-type", "application/json");
    const signal = input.signal
      ? AbortSignal.any([input.signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    try {
      return await fetchImpl(url, {
        method: init.method,
        headers,
        signal,
        ...(init.body !== undefined ? { body: JSON.stringify(init.body) } : {}),
      });
    } catch (error) {
      if (error instanceof CrossOriginCredentialRedirectError) {
        throw new ProviderModelDiscoveryError(error.message, "unexpected-response");
      }
      if (input.signal?.aborted) {
        throw new ProviderModelDiscoveryError("Model discovery was cancelled.", "aborted");
      }
      const timedOut = error instanceof Error && error.name === "TimeoutError";
      throw new ProviderModelDiscoveryError(
        timedOut
          ? `No answer from ${url.origin} within ${Math.round(timeoutMs / 1000)} seconds.`
          : `Could not connect to ${url.origin}. Check that the server is running and the base URL is correct.`,
        "unreachable",
      );
    }
  };
  const readJson = async (response: Response): Promise<unknown> => {
    try {
      return await response.json();
    } catch {
      throw new ProviderModelDiscoveryError("The endpoint did not return JSON.", "unexpected-response", response.status);
    }
  };
  return {
    async getJson(url, auth) {
      const response = await request(url, { method: "GET", auth });
      if (response.status === 401 || response.status === 403) {
        throw new ProviderModelDiscoveryError(
          "The endpoint rejected the credentials. Check the API key.",
          "unauthorized",
          response.status,
        );
      }
      if (response.status === 404 || response.status === 405) {
        throw new ProviderModelDiscoveryError("The endpoint does not list its models.", "not-found", response.status);
      }
      if (!response.ok) {
        throw new ProviderModelDiscoveryError(
          `The endpoint answered with HTTP ${response.status}.`,
          "unexpected-response",
          response.status,
        );
      }
      return readJson(response);
    },
    async tryGetJson(url) {
      try {
        const response = await request(url, { method: "GET", auth: "bearer" });
        return response.ok ? await response.json() : undefined;
      } catch (error) {
        if (error instanceof ProviderModelDiscoveryError && error.code === "aborted") throw error;
        return undefined;
      }
    },
    async tryPostJson(url, body) {
      try {
        const response = await request(url, { method: "POST", auth: "bearer", body });
        return response.ok ? await response.json() : undefined;
      } catch (error) {
        if (error instanceof ProviderModelDiscoveryError && error.code === "aborted") throw error;
        return undefined;
      }
    },
  };
}

/* ---------------------------------------------------------------- helpers */

export function parseBaseUrl(baseUrl: string): URL {
  try {
    const url = new URL(baseUrl.trim());
    if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("protocol");
    return url;
  } catch {
    throw new ProviderModelDiscoveryError("The base URL is not a valid http(s) URL.", "invalid-base-url");
  }
}

/** The runtime's server root: the base URL without a trailing OpenAI-style `/v1` segment. */
export function runtimeOrigin(base: URL): URL {
  const origin = new URL(base.toString());
  origin.pathname = origin.pathname.replace(/\/v1\/?$/, "/");
  origin.search = "";
  origin.hash = "";
  return origin;
}

export function joinPath(base: URL, path: string): URL {
  const url = new URL(base.toString());
  url.pathname = `${url.pathname.replace(/\/+$/, "")}/${path}`;
  url.search = "";
  url.hash = "";
  return url;
}

export function looksLikeEmbeddingModel(modelId: string, type?: string): boolean {
  if (type && /^embed/i.test(type)) return true;
  return /(?:^|[/_:.-])(?:text-)?embed(?:ding)?s?(?:$|[/_:.-])|(?:^|[/_-])(?:bge|e5|gte|nomic-embed|mxbai-embed)(?:$|[/_:.-])/i.test(
    modelId,
  );
}

function modelKindSortRank(kind: DiscoveredModel["kind"]): number {
  return kind === "chat" ? 0 : kind === "completion" ? 1 : 2;
}

export function sortModels(models: readonly DiscoveredModel[]): DiscoveredModel[] {
  return [...models].sort(
    (left, right) =>
      modelKindSortRank(left.kind) - modelKindSortRank(right.kind) ||
      Number(right.loaded === true) - Number(left.loaded === true) ||
      left.modelId.localeCompare(right.modelId),
  );
}

export async function mapWithConcurrency<T, R>(
  items: readonly T[],
  limit: number,
  run: (item: T) => Promise<R>,
): Promise<R[]> {
  const results: R[] = Array.from({ length: items.length });
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (next < items.length) {
      const index = next++;
      results[index] = await run(items[index]!);
    }
  });
  await Promise.all(workers);
  return results;
}

/** Drops undefined fields so results satisfy exact optional property types. */
export function compact<T extends object>(value: { [K in keyof T]?: T[K] | undefined }): T {
  return Object.fromEntries(Object.entries(value).filter(([, entry]) => entry !== undefined)) as T;
}

export function firstPositive(...values: Array<number | undefined>): number | undefined {
  return values.find((value): value is number => typeof value === "number" && Number.isFinite(value) && value > 0);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isPresent<T>(value: T | undefined | null): value is T {
  return value !== undefined && value !== null;
}

export function readString(record: Record<string, unknown>, key: string): string | undefined {
  const value = record[key];
  return typeof value === "string" && value.trim() ? value : undefined;
}

export function readNumber(record: Record<string, unknown>, key: string): number | undefined {
  const value = record[key];
  return typeof value === "number" && Number.isFinite(value) ? value : undefined;
}

export function readBoolean(record: Record<string, unknown>, key: string): boolean | undefined {
  const value = record[key];
  return typeof value === "boolean" ? value : undefined;
}

export function readStringArray(record: Record<string, unknown>, key: string): string[] | undefined {
  const value = record[key];
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === "string") : undefined;
}
