import { z } from "zod";
import { orvletWorkspaceRefSchema } from "./orvlet-protocol-legacy-types.js";

// Provider-independent web search (specs/web-search.md). A fixed list of search protocols the user
// can choose in Settings; nothing is contacted until the user selects one.

export const WEB_SEARCH_BACKEND_IDS = [
  "searxng",
  "brave",
  "tavily",
  "exa",
  "kagi",
  "duckduckgo",
  "provider",
] as const;
export type WebSearchBackendId = (typeof WEB_SEARCH_BACKEND_IDS)[number];
export const webSearchBackendIdSchema = z.enum(WEB_SEARCH_BACKEND_IDS);

export interface WebSearchBackendDescriptor {
  id: WebSearchBackendId;
  /** Display name shown in Settings, on the tool card and in the model-visible text. */
  label: string;
  needsApiKey: boolean;
  needsUrl: boolean;
  /** Reads a web page meant for people; best effort. */
  scraping: boolean;
}

export const WEB_SEARCH_BACKENDS: Readonly<Record<WebSearchBackendId, WebSearchBackendDescriptor>> = {
  searxng: { id: "searxng", label: "SearXNG", needsApiKey: false, needsUrl: true, scraping: false },
  brave: { id: "brave", label: "Brave Search", needsApiKey: true, needsUrl: false, scraping: false },
  tavily: { id: "tavily", label: "Tavily", needsApiKey: true, needsUrl: false, scraping: false },
  exa: { id: "exa", label: "Exa", needsApiKey: true, needsUrl: false, scraping: false },
  kagi: { id: "kagi", label: "Kagi", needsApiKey: true, needsUrl: false, scraping: false },
  duckduckgo: {
    id: "duckduckgo",
    label: "DuckDuckGo (HTML page)",
    needsApiKey: false,
    needsUrl: false,
    scraping: true,
  },
  provider: {
    id: "provider",
    label: "Custom provider endpoint",
    needsApiKey: false,
    needsUrl: false,
    scraping: false,
  },
};

export const WEB_SEARCH_CREDENTIAL_PREFIX = "web-search:";

/** Credential store key of a backend's API key. */
export function webSearchCredentialKey(backend: WebSearchBackendId): string {
  return `${WEB_SEARCH_CREDENTIAL_PREFIX}${backend}`;
}

export const WEB_SEARCH_URL_MAX_CHARS = 2048;
export const WEB_SEARCH_PROVIDER_ID_MAX_CHARS = 200;
const CREDENTIAL_QUERY_PARAMETER_NAMES = new Set([
  "apikey",
  "key",
  "token",
  "accesstoken",
  "auth",
  "authorization",
  "password",
  "secret",
  "sig",
  "signature",
]);

/** Returns an English problem with a SearXNG URL, or undefined when it can be used. */
export function validateWebSearchBaseUrl(value: string): string | undefined {  const trimmed = value.trim();
  if (!trimmed) return "Enter the SearXNG URL.";
  if (trimmed.length > WEB_SEARCH_URL_MAX_CHARS) return "The URL is too long.";
  let url: URL;
  try {
    url = new URL(trimmed);
  } catch {
    return "Enter a full URL such as http://127.0.0.1:8888.";
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") return "The URL must use http or https.";
  if (url.username || url.password) return "Remove the user name and password from the URL.";
  for (const name of url.searchParams.keys()) {
    if (CREDENTIAL_QUERY_PARAMETER_NAMES.has(name.toLowerCase().replace(/[-_]/g, ""))) {
      return "Remove credentials from the URL query.";
    }
  }
  return undefined;
}

/** Returns an English problem with a custom provider ID, or undefined when it can be saved. */
export function validateWebSearchProviderId(value: string): string | undefined {
  const trimmed = value.trim();
  if (!trimmed) return "Choose or enter a provider ID.";
  if (trimmed.length > WEB_SEARCH_PROVIDER_ID_MAX_CHARS) return "The provider ID is too long.";
  if (/\s/u.test(trimmed)) return "A provider ID cannot contain spaces.";
  // Control characters never belong in a provider ID and would be invisible in the field.
  for (const character of trimmed) {
    const code = character.charCodeAt(0);
    if (code < 0x20 || code === 0x7f) return "The provider ID contains a control character.";
  }
  return undefined;
}

/** Settings → Web search, read field by field so one bad field never invalidates the others. */
export const webSearchSettingsSchema = z.object({
  backend: webSearchBackendIdSchema.optional().catch(undefined),
  searxngUrl: z
    .string()
    .max(WEB_SEARCH_URL_MAX_CHARS)
    .refine((value) => validateWebSearchBaseUrl(value) === undefined)
    .optional()
    .catch(undefined),
  /** Custom provider whose declared standalone search endpoint the `provider` backend uses. */
  providerId: z
    .string()
    .trim()
    .refine((value) => validateWebSearchProviderId(value) === undefined)
    .optional()
    .catch(undefined),
  useProviderSearch: z.boolean().optional().catch(undefined),
  /** Backends with a saved key (presence metadata; the keys are in the credential store). */
  savedKeys: z.array(webSearchBackendIdSchema).max(WEB_SEARCH_BACKEND_IDS.length).optional().catch(undefined),
});
export type WebSearchSettings = z.infer<typeof webSearchSettingsSchema>;

/** Session runtime preference (no URL, no key). */
export const webSearchRuntimePreferenceSchema = z
  .object({
    backend: webSearchBackendIdSchema.optional(),
    useProviderSearch: z.boolean(),
  })
  .strict();
export type WebSearchRuntimePreference = z.infer<typeof webSearchRuntimePreferenceSchema>;

export function webSearchRuntimePreferenceFromSettings(
  settings: WebSearchSettings | undefined,
): WebSearchRuntimePreference {
  return {
    ...(settings?.backend ? { backend: settings.backend } : {}),
    useProviderSearch: settings?.useProviderSearch !== false,
  };
}

// interaction/resolveWebSearchBackend: agent → owning Host, answered per search request.
export const orvletWebSearchBackendRequestParamsSchema = z
  .object({
    requestId: z.string().trim().min(1).max(256),
    sessionId: z.string().trim().min(1).max(256),
    /** Must equal the runtime's own workspace; the Host refuses any other. */
    workspace: orvletWorkspaceRefSchema,
  })
  .strict();
export type OrvletWebSearchBackendRequestParams = z.infer<
  typeof orvletWebSearchBackendRequestParamsSchema
>;

export const orvletWebSearchBackendResponseSchema = z.union([
  z
    .object({
      ok: z.literal(true),
      backend: webSearchBackendIdSchema,
      baseUrl: z.string().min(1).max(WEB_SEARCH_URL_MAX_CHARS).optional(),
      apiKey: z.string().min(1).max(4096).optional(),
    })
    .strict(),
  z.object({ ok: z.literal(false), errorMessage: z.string().min(1).max(1000) }).strict(),
]);
export type OrvletWebSearchBackendResponse = z.infer<typeof orvletWebSearchBackendResponseSchema>;

/**
 * Host side: answers a backend request from the current settings and the credential store.
 * Never logs or returns anything but the key of the selected backend.
 */
export async function resolveWebSearchBackendForRequest(input: {
  settings: WebSearchSettings | undefined;
  loadCredential: (key: string) => Promise<string | null>;
  /** Declared standalone search URL of an effective provider, or undefined when it declares none. */
  loadProviderSearchUrl?: (providerId: string) => Promise<string | undefined>;
}): Promise<OrvletWebSearchBackendResponse> {
  const backend = input.settings?.backend;
  if (!backend) {
    return {
      ok: false,
      errorMessage: "No web search backend is configured. Choose one in Settings > Web search.",
    };
  }
  const descriptor = WEB_SEARCH_BACKENDS[backend];
  if (backend === "provider") {
    const providerId = input.settings?.providerId;
    const url = providerId ? await input.loadProviderSearchUrl?.(providerId).catch(() => undefined) : undefined;
    if (!providerId || !url || validateWebSearchBaseUrl(url)) {
      return {
        ok: false,
        errorMessage: providerId
          ? `Provider ${providerId} does not declare a standalone web search endpoint. Check Settings > Web search.`
          : "No provider is chosen for web search. Choose one in Settings > Web search.",
      };
    }
    return { ok: true, backend, baseUrl: url.trim() };
  }
  if (descriptor.needsUrl) {
    const url = input.settings?.searxngUrl;
    if (!url || validateWebSearchBaseUrl(url)) {
      return {
        ok: false,
        errorMessage: `${descriptor.label} has no valid URL. Set it in Settings > Web search.`,
      };
    }
    return { ok: true, backend, baseUrl: url.trim() };
  }
  if (!descriptor.needsApiKey) return { ok: true, backend };
  let apiKey: string | null;
  try {
    apiKey = await input.loadCredential(webSearchCredentialKey(backend));
  } catch {
    return {
      ok: false,
      errorMessage: `The saved ${descriptor.label} API key could not be read from the credential store.`,
    };
  }
  if (!apiKey?.trim()) {
    return {
      ok: false,
      errorMessage: `No API key is saved for ${descriptor.label}. Add one in Settings > Web search.`,
    };
  }
  return { ok: true, backend, apiKey: apiKey.trim() };
}
