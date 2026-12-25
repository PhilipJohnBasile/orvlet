// Applies a credential source's credential to each physical request and replaces it once when the
// provider rejects it (specs/cloud-provider-credentials.md, "Refresh on rejection").
//
// AWS credentials sign the request (SigV4); a bearer credential (helper key, Google access token)
// is already in the request's headers and is only replaced on refresh.

import type { Logger, ModelCredentialRefresh, ModelRequestAuth } from "@orvlet/contracts";
import { signAwsRequest } from "./aws-sigv4.js";
import { readProviderRequest, type ProviderFetch } from "./cloud-fetch-utils.js";
import { withRotatedKey } from "./credential-rotation-fetch.js";

const AWS_REJECTED_CREDENTIAL_ERRORS = new Set([
  "ExpiredToken",
  "ExpiredTokenException",
  "UnrecognizedClientException",
]);

/** Whether a response rejects the request's credential in a way a new credential can fix. */
export async function isRejectedCredentialResponse(response: Response): Promise<boolean> {
  if (response.status === 401) return true;
  if (response.status !== 403) return false;
  const header = response.headers.get("x-amzn-errortype")?.split(":")[0]?.trim();
  if (header) return AWS_REJECTED_CREDENTIAL_ERRORS.has(header);
  try {
    const body = JSON.parse((await response.clone().text()).slice(0, 16_000)) as { __type?: unknown };
    const type = typeof body.__type === "string" ? body.__type.split("#").pop()!.split(":")[0]! : "";
    return AWS_REJECTED_CREDENTIAL_ERRORS.has(type);
  } catch {
    return false;
  }
}

export interface CloudAuthFetchOptions {
  readonly providerId: string;
  /** The credential the request was built with. */
  readonly auth: ModelRequestAuth;
  /** Present for AWS SigV4 signing. */
  readonly aws?: { readonly region: string; readonly service: string };
  readonly refresh?: ModelCredentialRefresh;
  /** User-configured header names that may carry a bearer key. */
  readonly credentialHeaderNames?: readonly string[];
  /** Registers every newly received secret with the request's redactor before it is used. */
  readonly onCredential?: (auth: ModelRequestAuth) => void;
  readonly logger?: Logger;
}

export function createCloudAuthFetch(fetch: ProviderFetch, options: CloudAuthFetchOptions): ProviderFetch {
  if (!options.aws && !options.refresh) return fetch;
  // Shared by the requests of this resolved model: a refreshed credential serves the next ones too.
  let current: ModelRequestAuth = options.auth;
  return async (input, init) => {
    const request = await readProviderRequest(input, init);
    const build = (auth: ModelRequestAuth, headers: Headers): RequestInit => {
      if (!options.aws) return { ...request.init, method: request.method, headers, body: request.body };
      if (!auth.aws) {
        throw new Error("AWS credentials were not returned for this request.");
      }
      const plain: Record<string, string> = {};
      headers.forEach((value, name) => {
        plain[name] = value;
      });
      const signed = signAwsRequest({
        method: request.method,
        url: new URL(request.url),
        headers: plain,
        body: request.body,
        region: options.aws.region,
        service: options.aws.service,
        credentials: auth.aws,
      });
      return { ...request.init, method: request.method, headers: signed.headers, body: request.body };
    };
    const send = (auth: ModelRequestAuth, headers: Headers) => fetch(request.url, build(auth, headers));
    let headers = request.headers;
    // The SDK always sends a bearer key built with the credential this model was resolved with; a
    // later request of the same model uses the latest refreshed one.
    if (!options.aws && options.auth.apiKey && current.apiKey && current.apiKey !== options.auth.apiKey) {
      headers = withRotatedKey(headers, options.auth.apiKey, current.apiKey, options.credentialHeaderNames);
    }
    const used = current;
    const response = await send(used, headers);
    if (!options.refresh || response.redirected || !(await isRejectedCredentialResponse(response))) {
      return response;
    }
    const next = await options.refresh();
    const usable = options.aws ? Boolean(next?.aws) : Boolean(next?.apiKey?.trim());
    if (!next || !usable) return response;
    await response.body?.cancel().catch(() => undefined);
    options.onCredential?.(next);
    options.logger?.info("Provider rejected the credential; sending the request once more with a new one", {
      event: "model.credential.refreshed",
      module: "adapters.model",
      providerId: options.providerId,
      statusCode: response.status,
    });
    current = next;
    if (!options.aws && used.apiKey && next.apiKey) {
      headers = withRotatedKey(headers, used.apiKey, next.apiKey, options.credentialHeaderNames);
    }
    return send(next, headers);
  };
}
