// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// A read-only FHIR R4 client for encounter reviews (specs/encounter-review.md, "Connector"). It can
// only send GET: there is no method parameter, no body and no credential. Redirects are refused,
// Bundle `next` links must stay under the connector's base URL, and nothing is retried.

export const FHIR_REQUEST_TIMEOUT_MS = 20_000;
export const FHIR_RESPONSE_MAX_BYTES = 8 * 1024 * 1024;
export const FHIR_MAX_SEARCH_PAGES = 5;

export type FhirResource = { resourceType: string; id?: string; meta?: { versionId?: string; lastUpdated?: string } } & Record<string, unknown>;

/** The server could not be reached, timed out or answered with an error. */
export class FhirReadError extends Error {
  constructor(
    message: string,
    readonly kind: "unreachable" | "not-found" | "invalid" | "refused",
  ) {
    super(message);
  }
}

/** Validates a user-typed base URL: http(s), no credentials, query or fragment; no trailing slash. */
export function normalizeFhirBaseUrl(value: string): string {
  let url: URL;
  try {
    url = new URL(value.trim());
  } catch {
    throw new FhirReadError("Enter the FHIR server's base URL, for example https://fhir.example.org/r4.", "invalid");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new FhirReadError("The FHIR base URL must start with http:// or https://.", "invalid");
  if (url.username || url.password) throw new FhirReadError("The FHIR base URL cannot contain a user name or password.", "invalid");
  if (url.search || url.hash) throw new FhirReadError("The FHIR base URL cannot contain a query or fragment.", "invalid");
  return `${url.origin}${url.pathname.replace(/\/+$/u, "")}`;
}

export interface FhirReadClient {
  read(type: string, id: string, elements?: string[]): Promise<FhirResource>;
  search(type: string, params: Record<string, string>): Promise<FhirResource[]>;
  /** Every URL requested, in order, for tests and diagnostics (never logged). */
  readonly requested: string[];
}

export function createFhirReadClient(options: { baseUrl: string; fetch: typeof globalThis.fetch; signal: AbortSignal; timeoutMs?: number }): FhirReadClient {
  const base = normalizeFhirBaseUrl(options.baseUrl);
  const baseUrl = new URL(base);
  const requested: string[] = [];
  const timeoutMs = options.timeoutMs ?? FHIR_REQUEST_TIMEOUT_MS;

  const underBase = (url: URL) =>
    url.origin === baseUrl.origin && (url.pathname === baseUrl.pathname || url.pathname.startsWith(`${baseUrl.pathname.replace(/\/$/u, "")}/`) || baseUrl.pathname === "/");

  async function get(url: string, label: string): Promise<FhirResource> {
    if (options.signal.aborted) throw options.signal.reason;
    requested.push(url);
    let response: Response;
    try {
      response = await options.fetch(url, {
        method: "GET",
        // no-cache: a server must not answer a search from an earlier cached result set, or a
        // changed record could look unchanged.
        headers: { accept: "application/fhir+json", "cache-control": "no-cache" },
        redirect: "error",
        signal: AbortSignal.any([options.signal, AbortSignal.timeout(timeoutMs)]),
      });
    } catch (error) {
      if (options.signal.aborted) throw options.signal.reason;
      if ((error as Error)?.name === "TimeoutError") throw new FhirReadError(`The record server did not answer within ${Math.round(timeoutMs / 1000)} s.`, "unreachable");
      throw new FhirReadError(`The record server at ${baseUrl.host} could not be reached.`, "unreachable");
    }
    if (response.status === 404 || response.status === 410) throw new FhirReadError(`${label} was not found on the record server.`, "not-found");
    if (response.status === 401 || response.status === 403) throw new FhirReadError(`The record server refused to read ${label} (HTTP ${response.status}).`, "refused");
    if (!response.ok) throw new FhirReadError(`The record server answered HTTP ${response.status} for ${label}.`, "unreachable");
    const declared = Number(response.headers.get("content-length") ?? "0");
    if (declared > FHIR_RESPONSE_MAX_BYTES) throw new FhirReadError(`The answer for ${label} is larger than 8 MiB.`, "invalid");
    let text: string;
    try {
      text = await response.text();
    } catch {
      if (options.signal.aborted) throw options.signal.reason;
      throw new FhirReadError(`The record server stopped while sending ${label}.`, "unreachable");
    }
    if (text.length > FHIR_RESPONSE_MAX_BYTES) throw new FhirReadError(`The answer for ${label} is larger than 8 MiB.`, "invalid");
    let parsed: unknown;
    try {
      parsed = JSON.parse(text);
    } catch {
      throw new FhirReadError(`The record server's answer for ${label} is not FHIR JSON.`, "invalid");
    }
    if (!parsed || typeof parsed !== "object" || typeof (parsed as { resourceType?: unknown }).resourceType !== "string") {
      throw new FhirReadError(`The record server's answer for ${label} is not a FHIR resource.`, "invalid");
    }
    return parsed as FhirResource;
  }

  return {
    requested,
    async read(type, id, elements) {
      const url = new URL(`${base}/${type}/${encodeURIComponent(id)}`);
      if (elements?.length) url.searchParams.set("_elements", elements.join(","));
      const resource = await get(url.toString(), `${type}/${id}`);
      if (resource.resourceType !== type || resource.id !== id) throw new FhirReadError(`The record server answered with another resource for ${type}/${id}.`, "invalid");
      return resource;
    },
    async search(type, params) {
      const url = new URL(`${base}/${type}`);
      for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
      const resources: FhirResource[] = [];
      let next: string | null = url.toString();
      for (let page = 0; next && page < FHIR_MAX_SEARCH_PAGES; page++) {
        const bundle = await get(next, `the ${type} search`);
        if (bundle.resourceType !== "Bundle") throw new FhirReadError(`The ${type} search did not return a Bundle.`, "invalid");
        for (const entry of (bundle.entry as Array<{ resource?: FhirResource; search?: { mode?: string } }> | undefined) ?? []) {
          if (entry.resource && entry.resource.resourceType === type && entry.search?.mode !== "include" && entry.search?.mode !== "outcome") resources.push(entry.resource);
        }
        const link = ((bundle.link as Array<{ relation?: string; url?: string }> | undefined) ?? []).find((candidate) => candidate.relation === "next")?.url;
        next = null;
        if (link) {
          let nextUrl: URL;
          try {
            nextUrl = new URL(link, `${base}/`);
          } catch {
            throw new FhirReadError(`The ${type} search returned an invalid next page link.`, "invalid");
          }
          if (!underBase(nextUrl)) throw new FhirReadError(`The ${type} search pointed to a page outside the connector's base URL; it was not followed.`, "invalid");
          next = nextUrl.toString();
        }
      }
      if (next) throw new FhirReadError(`The ${type} search has more than ${FHIR_MAX_SEARCH_PAGES} pages; narrow the selection.`, "invalid");
      return resources;
    },
  };
}
