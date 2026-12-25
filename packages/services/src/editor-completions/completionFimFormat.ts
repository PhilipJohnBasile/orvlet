// The FIM eligibility of a completion provider (specs/inline-tab-completion.md), kept apart from
// editorCompletionService.ts so the FIM comparison service imports it without an import cycle.
import { isLoopbackProviderBaseUrl } from "@orvlet/provider";
import { detectFimFormat, type EditorCompletionFimFormat, type FimModelFormat, type FimModelIdentity } from "@orvlet/shared";

/** What the service needs to know about a provider; built by the Host from its registry. */
export interface CompletionProviderFacts {
  providerId: string;
  name: string;
  /** The provider's API format. */
  apiType: string;
  baseUrl: string | null;
  /** The endpoint is on this Mac or the local network. */
  local: boolean;
  /** No API key, header credential or credential source. */
  keyless: boolean;
  privacyFilter: boolean;
  /** The Orvlet Engine provider (its endpoint and token come from the Host's engine port). */
  engine: boolean;
  /** Optional built-in template id (such as `wisp-fim` or `wisp-gateway`). */
  templateId?: string | null;
  /**
   * True when the provider uses a plain API key (no custom headers or external credential source)
   * on a loopback endpoint so raw FIM can send `Authorization: Bearer <apiKey>` to that origin.
   */
  bearerAuthFim?: boolean;
}

/**
 * True when an external OpenAI-compatible loopback provider is allowed to use raw FIM with a
 * configured bearer token (`WISP_SERVE_TOKEN` on `wisp-fim`/`wisp-gateway`, or another loopback
 * bearer-key FIM endpoint) while preserving privacy filters and locality boundaries.
 */
export function isAuthenticatedLoopbackFimProvider(
  provider: CompletionProviderFacts,
  bearerAuthAvailable = true,
): boolean {
  if (
    provider.engine ||
    provider.keyless ||
    provider.privacyFilter ||
    !provider.local ||
    provider.apiType !== "openai-chat-completions" ||
    !provider.baseUrl ||
    !isLoopbackProviderBaseUrl(provider.baseUrl)
  ) {
    return false;
  }
  const wispTemplate = provider.templateId === "wisp-fim" || provider.templateId === "wisp-gateway";
  return bearerAuthAvailable && (provider.bearerAuthFim === true || (wispTemplate && provider.bearerAuthFim !== false));
}

/**
 * The FIM family to use, or null for the chat path. An Orvlet Engine provider qualifies only when this
 * Host has the engine (`engineAvailable`); its raw `/v1/completions` route serves the prompt as sent.
 */
export function completionFimFormat(
  setting: EditorCompletionFimFormat,
  modelId: string,
  provider: CompletionProviderFacts,
  engineAvailable = false,
  bearerAuthAvailable = true,
  modelMeta?: FimModelIdentity | null,
): FimModelFormat | null {
  if (setting === "off" || provider.privacyFilter) return null;
  const eligible = provider.engine
    ? engineAvailable
    : provider.apiType === "openai-chat-completions" &&
      provider.local &&
      Boolean(provider.baseUrl) &&
      (provider.keyless || isAuthenticatedLoopbackFimProvider(provider, bearerAuthAvailable));
  if (!eligible) return null;
  return setting === "auto" ? detectFimFormat(modelId, modelMeta) : setting;
}
