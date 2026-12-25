// SPDX-License-Identifier: Apache-2.0
// Copyright 2026 Orvlet contributors.
// Continuing-education provider adapters (specs/continuing-education-records.md, "Providers"). An
// adapter knows one provider interface. The registry holds exactly one kind: the local test
// provider, which is not accredited and whose credits are not real. Nothing here can mark a
// provider accredited. Every answer is validated at runtime; requests have a timeout, follow no
// redirects and are never retried here (the person starts every retry).
import { createPublicKey, verify } from "node:crypto";
import type { z } from "zod";
import { continuingEducationCanonicalJson, type ContinuingEducationHandoffPayload } from "@orvlet/shared/continuing-education-records";
import {
  CE_TEST_PROVIDER_PROTOCOL,
  ceProviderDescriptorSchema,
  ceProviderStatusSchema,
  ceSubmitAnswerSchema,
  type CeProviderStatus,
  type ContinuingEducationStoredProvider,
} from "@orvlet/shared/continuing-education-store";

export type CeSubmitOutcome =
  | { kind: "acknowledged"; submissionId: string; duplicate: boolean }
  | { kind: "rejected"; reason: string }
  | { kind: "unreachable"; error: string };

export type CeStatusOutcome = { kind: "status"; status: CeProviderStatus } | { kind: "unreachable"; error: string } | { kind: "unknown" };

export interface ContinuingEducationProviderAdapter {
  readonly kind: string;
  /** Shown next to every provider of this kind. */
  readonly label: string;
  readonly testOnly: boolean;
  /** Reads the provider's identity and signing key once, when the person adds it. */
  describe(baseUrl: string): Promise<{ id: string; name: string; publicKey: string }>;
  submit(provider: ContinuingEducationStoredProvider, payload: ContinuingEducationHandoffPayload): Promise<CeSubmitOutcome>;
  status(provider: ContinuingEducationStoredProvider, dedupeKey: string): Promise<CeStatusOutcome>;
}

const REQUEST_TIMEOUT_MS = 10_000;
const LOOPBACK_HOSTS = new Set(["127.0.0.1", "localhost", "[::1]", "::1"]);

/** The local test provider must run on this Mac. */
export function assertLoopbackProviderUrl(baseUrl: string): string {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    throw new Error("Enter the provider address, for example http://127.0.0.1:4555.");
  }
  if (url.protocol !== "http:" && url.protocol !== "https:") throw new Error("The provider address must start with http:// or https://.");
  if (!LOOPBACK_HOSTS.has(url.hostname)) throw new Error("The local test provider must run on this Mac (127.0.0.1, localhost or [::1]).");
  if (url.username || url.password) throw new Error("The provider address must not contain a user name or password.");
  return url.origin;
}

async function requestJson(url: string, init: { method: "GET" | "POST"; body?: unknown }): Promise<{ status: number; body: unknown } | { error: string }> {
  try {
    const response = await fetch(url, {
      method: init.method,
      redirect: "error",
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      headers: init.body === undefined ? {} : { "content-type": "application/json" },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });
    const text = await response.text();
    let body: unknown = null;
    try {
      body = text ? JSON.parse(text) : null;
    } catch {
      body = null;
    }
    return { status: response.status, body };
  } catch (error) {
    const cause = (error as { cause?: { code?: string } }).cause?.code;
    const name = (error as { name?: string }).name;
    return { error: name === "TimeoutError" ? "The provider did not answer within 10 seconds." : cause === "ECONNREFUSED" ? "The provider is not reachable (connection refused)." : "The provider is not reachable." };
  }
}

function parseOrThrow<T extends z.ZodTypeAny>(schema: T, value: unknown, what: string): z.infer<T> {
  const parsed = schema.safeParse(value);
  if (!parsed.success) throw new Error(`The provider sent an invalid ${what}.`);
  return parsed.data;
}

const errorOf = (body: unknown) =>
  body && typeof body === "object" && typeof (body as { error?: unknown }).error === "string" ? String((body as { error: string }).error).slice(0, 900) : null;

export const localTestProviderAdapter: ContinuingEducationProviderAdapter = {
  kind: "orvlet-local-test-provider-v1",
  label: "Local test provider (not accredited, credits are not real)",
  testOnly: true,
  async describe(baseUrl) {
    const origin = assertLoopbackProviderUrl(baseUrl);
    const answer = await requestJson(`${origin}/descriptor`, { method: "GET" });
    if ("error" in answer) throw new Error(answer.error);
    if (answer.status !== 200) throw new Error(`The provider answered ${answer.status}.`);
    const descriptor = parseOrThrow(ceProviderDescriptorSchema, answer.body, `descriptor (expected ${CE_TEST_PROVIDER_PROTOCOL})`);
    // The key must be a usable Ed25519 key before it is pinned.
    if (createPublicKey({ key: Buffer.from(descriptor.publicKey, "base64"), format: "der", type: "spki" }).asymmetricKeyType !== "ed25519") {
      throw new Error("The provider's signing key is not an Ed25519 key.");
    }
    return { id: descriptor.id, name: descriptor.name, publicKey: descriptor.publicKey };
  },
  async submit(provider, payload) {
    const answer = await requestJson(`${provider.baseUrl}/submissions`, { method: "POST", body: { payload } });
    if ("error" in answer) return { kind: "unreachable", error: answer.error };
    if (answer.status >= 500) return { kind: "unreachable", error: `The provider answered ${answer.status}; the submission stays queued.` };
    if (answer.status >= 400) return { kind: "rejected", reason: errorOf(answer.body) ?? `The provider refused the submission (${answer.status}).` };
    const parsed = parseOrThrow(ceSubmitAnswerSchema, answer.body, "submission answer");
    return { kind: "acknowledged", submissionId: parsed.submissionId, duplicate: parsed.duplicate === true };
  },
  async status(provider, dedupeKey) {
    const answer = await requestJson(`${provider.baseUrl}/submissions/${encodeURIComponent(dedupeKey)}`, { method: "GET" });
    if ("error" in answer) return { kind: "unreachable", error: answer.error };
    if (answer.status === 404) return { kind: "unknown" };
    if (answer.status !== 200) return { kind: "unreachable", error: `The provider answered ${answer.status}.` };
    return { kind: "status", status: parseOrThrow(ceProviderStatusSchema, answer.body, "status") };
  },
};

export const CONTINUING_EDUCATION_ADAPTERS: readonly ContinuingEducationProviderAdapter[] = [localTestProviderAdapter];

/** True only when `signature` is the pinned key's Ed25519 signature of the body's canonical JSON. */
export function verifyProviderSignature(publicKeyBase64: string, signed: { body: unknown; signature: string }): boolean {
  try {
    const key = createPublicKey({ key: Buffer.from(publicKeyBase64, "base64"), format: "der", type: "spki" });
    return verify(null, Buffer.from(continuingEducationCanonicalJson(signed.body)), key, Buffer.from(signed.signature, "base64"));
  } catch {
    return false;
  }
}
