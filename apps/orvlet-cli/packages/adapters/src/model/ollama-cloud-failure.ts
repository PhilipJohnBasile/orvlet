// Ollama Cloud inference failures (specs/ollama-cloud-signin-v153-row-625.md, "Cloud inference
// failures").
//
// A `:cloud` model runs on Ollama's hosted service through the user's Ollama server. That server,
// not Orvlet, decides whether it is signed in and whether the account's plan or usage allows the
// model. Its refusals arrive as ordinary HTTP errors: a signed-out 401 whose message is
// "Unauthorized" (a real Ollama 0.40.2 daemon sends `{"error":"Unauthorized"}` natively and the same
// message in OpenAI's error object on `/v1`; `/api/me` adds a `signin_url`), and a subscription or
// usage refusal whose message names the plan or usage. Without this layer every such
// response would surface as the generic "Provider authentication failed.", which hides both the
// fix (sign the Ollama server in) and Ollama's own explanation.
//
// This layer only relabels a refusal Ollama itself identified. It reads at most 64 KiB of a non-OK
// response, never retries, never sends a request of its own and never opens the sign-in URL (the
// account card in Settings does that after an explicit click). Every other response passes through
// unchanged, with its body unread.

import { isLocalNetworkProviderBaseUrl } from "@orvlet/provider";
import { isLocalOllamaEndpoint } from "./ollama-native-chat-request.js";

export const OLLAMA_CLOUD_SIGN_IN_REQUIRED_CODE = "ollama_cloud_sign_in_required";
export const OLLAMA_CLOUD_PLAN_OR_USAGE_LIMIT_CODE = "ollama_cloud_plan_or_usage_limit";

export const OLLAMA_CLOUD_SIGN_IN_REQUIRED_MESSAGE =
  "This Ollama server is not signed in to Ollama, which Ollama Cloud models need. In Orvlet, open Settings → Model settings, choose this Ollama provider and select Sign in under Ollama Cloud account, or run `ollama signin` on the computer that runs Ollama. Then send the message again.";

const MAX_OLLAMA_ERROR_BODY_BYTES = 64 * 1024;
const RELABELED_STATUSES = new Set([401, 402, 403, 429]);
// Ollama's subscription and usage refusals name the plan, the usage or the upgrade page. A refusal
// without those words keeps the shared rate-limit or access handling.
const PLAN_OR_USAGE_PATTERN = /\b(subscription|usage|upgrade|plan)\b/iu;

type ProviderFetch = typeof globalThis.fetch;

export interface OllamaCloudFailureFetchOptions {
  readonly providerTemplateId?: string | null;
  readonly baseURL: string | undefined;
}

/** Whether a provider's endpoint is an Ollama server whose refusals this layer can read. */
export function isOllamaProviderEndpoint(
  providerTemplateId: string | null | undefined,
  baseURL: string | undefined,
): boolean {
  return providerTemplateId === "ollama" || isLocalOllamaEndpoint(providerTemplateId, baseURL);
}

export function createOllamaCloudFailureFetch(
  fetch: ProviderFetch,
  options: OllamaCloudFailureFetchOptions,
): ProviderFetch {
  if (!isOllamaProviderEndpoint(options.providerTemplateId, options.baseURL)) return fetch;
  // A signed-out Ollama server is a property of a server the user runs. A 401 from Ollama's own
  // hosted API (an API-key provider) means the key was refused and keeps the generic handling.
  const signInApplies = isLocalNetworkProviderBaseUrl(options.baseURL);

  return async (input, init) => {
    const response = await fetch(input, init);
    if (response.ok || !RELABELED_STATUSES.has(response.status)) return response;

    const refusal = await readOllamaRefusal(response);
    if (!refusal) return response;

    let code: string | undefined;
    if (response.status === 401) {
      if (signInApplies && (refusal.signInUrl || refusal.message.toLowerCase() === "unauthorized")) {
        code = OLLAMA_CLOUD_SIGN_IN_REQUIRED_CODE;
      }
    } else if (PLAN_OR_USAGE_PATTERN.test(refusal.message)) {
      code = OLLAMA_CLOUD_PLAN_OR_USAGE_LIMIT_CODE;
    }
    if (!code) return response;

    void response.body?.cancel().catch(() => {});
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    headers.delete("content-encoding");
    headers.set("content-type", "application/json");
    // The sign-in URL carries this server's public key; it is not repeated into the error, which
    // is logged and shown. The account card asks the server for a fresh one.
    return new Response(
      JSON.stringify({ error: { message: refusal.message, type: "ollama_cloud", code } }),
      { status: response.status, statusText: response.statusText, headers },
    );
  };
}

async function readOllamaRefusal(
  response: Response,
): Promise<{ message: string; signInUrl: boolean } | undefined> {
  const declaredLength = Number(response.headers.get("content-length"));
  if (Number.isFinite(declaredLength) && declaredLength > MAX_OLLAMA_ERROR_BODY_BYTES) return undefined;
  const reader = response.clone().body?.getReader();
  if (!reader) return undefined;

  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      total += chunk.value.byteLength;
      if (total > MAX_OLLAMA_ERROR_BODY_BYTES) {
        // A cancelled branch of a tee settles only when the other branch is cancelled too, and the
        // original response is returned unread, so this is not awaited.
        void reader.cancel().catch(() => {});
        return undefined;
      }
      chunks.push(chunk.value);
    }
  } catch {
    return undefined;
  } finally {
    reader.releaseLock();
  }

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder().decode(Buffer.concat(chunks)));
  } catch {
    return undefined;
  }
  if (!body || typeof body !== "object" || Array.isArray(body)) return undefined;
  const record = body as Record<string, unknown>;
  const nested =
    record.error && typeof record.error === "object" && !Array.isArray(record.error)
      ? (record.error as Record<string, unknown>)
      : undefined;
  const rawMessage = typeof record.error === "string" ? record.error : nested?.message;
  if (typeof rawMessage !== "string") return undefined;
  const message = rawMessage.replace(/\s+/gu, " ").trim().slice(0, 1_000);
  if (!message) return undefined;
  return { message, signInUrl: isOllamaSignInUrl(record.signin_url) };
}

function isOllamaSignInUrl(value: unknown): boolean {
  if (typeof value !== "string" || value.length > 4_096) return false;
  try {
    const url = new URL(value);
    return url.protocol === "https:" && url.origin === "https://ollama.com";
  } catch {
    return false;
  }
}
