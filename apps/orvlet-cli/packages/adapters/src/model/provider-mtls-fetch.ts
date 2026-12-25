// Mutual TLS client certificate for an Anthropic-compatible endpoint (specs/provider-mtls.md).
// The certificate and key files are read when a request connects. Neither path nor file content is ever
// logged or placed in an error message: errors name the setting only.

import { createHash } from "node:crypto";
import { readFile } from "node:fs/promises";
import { rootCertificates } from "node:tls";
import { Agent, fetch as undiciFetch } from "undici";
import { MODEL_HTTP_DISPATCHER_TIMEOUTS, toUndiciArguments } from "./model-http-dispatcher.js";

type ModelFetch = typeof globalThis.fetch;

export const MTLS_PAIR_ERROR = "Client certificate and client key must be set together.";

export class ProviderMtlsError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ProviderMtlsError";
  }
}

export interface ProviderMtlsSettings {
  readonly clientCertFile?: string | null | undefined;
  readonly clientKeyFile?: string | null | undefined;
}

/** Both or neither. Returns the pair, `undefined` when neither is set; throws when only one is set. */
export function resolveProviderMtlsPair(
  settings: ProviderMtlsSettings,
): { certFile: string; keyFile: string } | undefined {
  const certFile = settings.clientCertFile?.trim() ?? "";
  const keyFile = settings.clientKeyFile?.trim() ?? "";
  if (!certFile && !keyFile) return undefined;
  if (!certFile || !keyFile) throw new ProviderMtlsError(MTLS_PAIR_ERROR);
  return { certFile, keyFile };
}

async function readCredential(file: string, setting: "certificate" | "key"): Promise<Buffer> {
  let content: Buffer;
  try {
    content = await readFile(file);
  } catch {
    // The system error text contains the path; it is deliberately dropped.
    throw new ProviderMtlsError(`The client ${setting} file setting could not be read.`);
  }
  if (content.length === 0) throw new ProviderMtlsError(`The client ${setting} file setting could not be read.`);
  return content;
}

export interface ProviderMtlsFetchOptions extends ProviderMtlsSettings {
  /** Base URL of the provider; only requests to this origin carry the certificate. */
  readonly baseUrl: string;
  /** Used for requests to any other origin. */
  readonly fetch: ModelFetch;
  /** The configured custom certificate authority file, added to the system roots when verifying the server (specs/provider-mtls.md). */
  readonly caCertFile?: string | undefined;
}

/**
 * Returns `options.fetch` unchanged when neither setting is set. Otherwise requests to the provider's origin go
 * through an undici Agent whose TLS connect options carry the client certificate and key.
 */
export function createProviderMtlsFetch(options: ProviderMtlsFetchOptions): ModelFetch {
  const pair = resolveProviderMtlsPair(options);
  if (!pair) return options.fetch;
  const origin = new URL(options.baseUrl).origin;
  let current: { digest: string; agent: Agent } | undefined;

  const agentFor = async (): Promise<Agent> => {
    const [cert, key] = await Promise.all([
      readCredential(pair.certFile, "certificate"),
      readCredential(pair.keyFile, "key"),
    ]);
    const caPem = options.caCertFile ? await readFile(options.caCertFile).catch(() => undefined) : undefined;
    const digest = createHash("sha256").update(cert).update("\0").update(key).update("\0").update(caPem ?? "").digest("hex");
    if (current?.digest === digest) return current.agent;
    const previous = current?.agent;
    const agent = new Agent({ ...MODEL_HTTP_DISPATCHER_TIMEOUTS, connect: { cert, key, ...(caPem ? { ca: [...rootCertificates, caPem.toString("utf8")] } : {}) } });
    current = { digest, agent };
    if (previous) void previous.close().catch(() => undefined);
    return agent;
  };

  return async (input, init) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    let sameOrigin = false;
    try {
      sameOrigin = new URL(url).origin === origin;
    } catch {
      sameOrigin = false;
    }
    if (!sameOrigin) return options.fetch(input, init);
    const dispatcher = await agentFor();
    const [target, requestInit] = toUndiciArguments(input, init);
    const response = await undiciFetch(target, { ...requestInit, dispatcher });
    return response as unknown as Response;
  };
}
