/** Ollama's installation-owned Cloud account lifecycle; see specs/ollama-cloud-signin-v153-row-625.md. */
import { isLocalNetworkHost, type ProviderSettingsFacade, type ProviderId } from "@orvlet/provider";
import { joinPath, parseBaseUrl, runtimeOrigin } from "./providerModelDiscoveryHttp.js";

const OLLAMA_ACCOUNT_TIMEOUT_MS = 8_000;
const OLLAMA_ACCOUNT_RESPONSE_LIMIT = 64 * 1024;
const OLLAMA_ACCOUNT_ERROR_LIMIT = 500;

export type OllamaCloudAccountStatus =
  | { readonly state: "signed-in"; readonly name: string; readonly plan?: string }
  | { readonly state: "signed-out" };

export interface OllamaCloudAccountOperations {
  getOllamaCloudAccountStatus(providerId: ProviderId): Promise<OllamaCloudAccountStatus>;
  /** Gets a fresh, endpoint-issued Ollama browser sign-in URL; it is never persisted. */
  getOllamaCloudSignInUrl(providerId: ProviderId): Promise<string>;
  signOutOllamaCloudAccount(providerId: ProviderId): Promise<void>;
}

export type OllamaCloudAccountErrorCode =
  | "provider-not-found"
  | "not-ollama"
  | "unsupported-endpoint"
  | "invalid-endpoint"
  | "invalid-response"
  | "request-failed"
  | "sign-in-link-unavailable"
  | "already-signed-in";

export class OllamaCloudAccountError extends Error {
  constructor(
    message: string,
    readonly code: OllamaCloudAccountErrorCode,
    readonly statusCode?: number,
  ) {
    super(message);
    this.name = "OllamaCloudAccountError";
  }
}

type OllamaUserResponse = Record<string, unknown>;
type AccountEndpoint = (path: string) => Promise<Response>;

/**
 * Account operations belong to the configured Ollama daemon. They intentionally omit Orvlet's
 * provider credentials: that daemon owns its own cloud identity and signing keys.
 */
export function createOllamaCloudAccountOperations(
  facade: Pick<ProviderSettingsFacade, "getView">,
  ensureReady: () => Promise<void>,
  fetchImpl: typeof fetch = globalThis.fetch,
): OllamaCloudAccountOperations {
  const requestFor = async (providerId: ProviderId): Promise<AccountEndpoint> => {
    await ensureReady();
    const provider = facade.getView().providers.find((item) => item.providerId === providerId);
    if (!provider) {
      throw new OllamaCloudAccountError("This provider no longer exists.", "provider-not-found");
    }
    if (provider.templateId !== "ollama") {
      throw new OllamaCloudAccountError("Cloud sign-in is available for Ollama providers.", "not-ollama");
    }
    const baseUrl = provider.effectiveConfig.api?.baseUrl;
    if (!baseUrl?.trim()) {
      throw new OllamaCloudAccountError("Set the Ollama server URL before checking its account.", "invalid-endpoint");
    }

    let base: URL;
    try {
      base = parseBaseUrl(baseUrl);
    } catch {
      throw new OllamaCloudAccountError("The Ollama server URL is not a valid HTTP or HTTPS URL.", "invalid-endpoint");
    }
    if (base.username || base.password || base.search || base.hash) {
      throw new OllamaCloudAccountError(
        "Remove credentials, query parameters, and fragments from the Ollama server URL.",
        "invalid-endpoint",
      );
    }
    if (!isLocalNetworkHost(base.hostname)) {
      throw new OllamaCloudAccountError(
        "Ollama sign-in uses the local or private-network Ollama server configured for this provider.",
        "unsupported-endpoint",
      );
    }

    const origin = runtimeOrigin(base);
    return async (path) => {
      let response: Response;
      try {
        response = await fetchImpl(joinPath(origin, path), {
          method: "POST",
          headers: { accept: "application/json" },
          redirect: "manual",
          signal: AbortSignal.timeout(OLLAMA_ACCOUNT_TIMEOUT_MS),
        });
      } catch (error) {
        if (error instanceof Error && error.name === "TimeoutError") {
          throw new OllamaCloudAccountError(
            "The Ollama account request timed out. Check that the server is responding.",
            "request-failed",
          );
        }
        throw new OllamaCloudAccountError(
          "Could not reach the configured Ollama server. Check that it is running and try again.",
          "request-failed",
        );
      }
      if (response.status >= 300 && response.status < 400) {
        throw new OllamaCloudAccountError(
          "The Ollama server redirected an account request. Redirects are disabled for sign-in.",
          "request-failed",
          response.status,
        );
      }
      return response;
    };
  };

  const readMe = async (providerId: ProviderId): Promise<{ response: Response; body: OllamaUserResponse }> => {
    const endpoint = await requestFor(providerId);
    const response = await endpoint("api/me");
    const body = await readJsonObject(response);
    return { response, body };
  };

  return {
    async getOllamaCloudAccountStatus(providerId) {
      const { response, body } = await readMe(providerId);
      if (response.status === 401) {
        if (!readTrustedOllamaSignInUrl(body.signin_url)) {
          throw new OllamaCloudAccountError(
            "Ollama reports this server is signed out but did not provide a valid sign-in link. Run `ollama signin` on the computer that hosts this server.",
            "sign-in-link-unavailable",
            response.status,
          );
        }
        return { state: "signed-out" };
      }
      if (!response.ok) throw accountRequestError(response.status, body);

      const name = readBoundedString(body.name, 128);
      const plan = readBoundedString(body.plan, 64);
      if (!name) {
        throw new OllamaCloudAccountError(
          "Ollama answered, but did not return a valid account name.",
          "invalid-response",
          response.status,
        );
      }
      return { state: "signed-in", name, ...(plan ? { plan } : {}) };
    },

    async getOllamaCloudSignInUrl(providerId) {
      const { response, body } = await readMe(providerId);
      if (response.ok) {
        throw new OllamaCloudAccountError("This Ollama server is already signed in.", "already-signed-in");
      }
      if (response.status !== 401) throw accountRequestError(response.status, body);
      const signInUrl = readTrustedOllamaSignInUrl(body.signin_url);
      if (!signInUrl) {
        throw new OllamaCloudAccountError(
          "Ollama did not provide a sign-in link. Run `ollama signin` on the computer that hosts this server.",
          "sign-in-link-unavailable",
          response.status,
        );
      }
      return signInUrl;
    },

    async signOutOllamaCloudAccount(providerId) {
      const endpoint = await requestFor(providerId);
      const response = await endpoint("api/signout");
      if (response.ok || response.status === 401) return;
      const body = await readJsonObject(response);
      throw accountRequestError(response.status, body, "signing out");
    },
  };
}

/** Only the official Ollama web origin may be opened for a daemon-issued sign-in URL. */
export function readTrustedOllamaSignInUrl(value: unknown): string | undefined {
  if (typeof value !== "string" || value.length > 4_096) return undefined;
  try {
    const url = new URL(value);
    if (
      url.protocol !== "https:" ||
      url.origin !== "https://ollama.com" ||
      url.username ||
      url.password ||
      url.hash
    ) {
      return undefined;
    }
    return url.toString();
  } catch {
    return undefined;
  }
}

async function readJsonObject(response: Response): Promise<OllamaUserResponse> {
  const contentLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(contentLength) && contentLength > OLLAMA_ACCOUNT_RESPONSE_LIMIT) {
    await response.body?.cancel().catch(() => {});
    throw oversizedAccountResponseError(response.status);
  }

  const reader = response.body?.getReader();
  if (!reader) return {};

  const chunks: Uint8Array[] = [];
  let totalBytes = 0;
  let bytes: Uint8Array;
  try {
    while (true) {
      const result = await reader.read();
      if (result.done) break;
      if (result.value.byteLength > OLLAMA_ACCOUNT_RESPONSE_LIMIT - totalBytes) {
        await reader.cancel().catch(() => {});
        throw oversizedAccountResponseError(response.status);
      }
      if (result.value.byteLength > 0) {
        chunks.push(result.value);
        totalBytes += result.value.byteLength;
      }
    }
    bytes = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.byteLength;
    }
  } catch (error) {
    if (error instanceof OllamaCloudAccountError) throw error;
    throw new OllamaCloudAccountError("Ollama's account response could not be read.", "invalid-response", response.status);
  } finally {
    reader.releaseLock();
  }

  const text = new TextDecoder().decode(bytes);
  if (!text.trim()) return {};
  try {
    const value: unknown = JSON.parse(text);
    return isRecord(value) ? value : {};
  } catch {
    return {};
  }
}

function oversizedAccountResponseError(statusCode: number): OllamaCloudAccountError {
  return new OllamaCloudAccountError("Ollama returned an oversized account response.", "invalid-response", statusCode);
}

function accountRequestError(
  statusCode: number,
  body: OllamaUserResponse,
  action = "checking the account",
): OllamaCloudAccountError {
  if (statusCode === 404 || statusCode === 405) {
    return new OllamaCloudAccountError(
      `This Ollama server does not support account ${action} (HTTP ${statusCode}). Run \`ollama signin\` on the computer that hosts it.`,
      "unsupported-endpoint",
      statusCode,
    );
  }
  const detail = readBoundedString(body.error, OLLAMA_ACCOUNT_ERROR_LIMIT);
  return new OllamaCloudAccountError(
    `Ollama returned HTTP ${statusCode} while ${action}${detail ? `: ${detail}` : "."}`,
    "request-failed",
    statusCode,
  );
}

function readBoundedString(value: unknown, maximum: number): string | undefined {
  if (typeof value !== "string") return undefined;
  const normalized = Array.from(value, (character) => {
    const codePoint = character.codePointAt(0);
    return codePoint !== undefined && (codePoint < 0x20 || codePoint === 0x7f) ? " " : character;
  })
    .join("")
    .trim();
  return normalized ? normalized.slice(0, maximum) : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}
