// The Host's owner of credential sources (specs/cloud-provider-credentials.md, "Ownership").
//
// One instance per Host holds the in-memory cache of what each provider's source produced. Nothing
// here is persisted; a restart starts empty.

import { homedir } from "node:os";
import {
  PROVIDER_KEY_HELPER_DEFAULT_TIMEOUT_MS,
  PROVIDER_KEY_HELPER_DEFAULT_TTL_SECONDS,
  type ProviderCredentialSource,
} from "@orvlet/provider";
import { createServiceLogger } from "../../logger/serviceLogger.js";
import {
  parseStoredAwsKeys,
  resolveAwsEnvironmentCredentials,
  resolveAwsProfileCredentials,
  type AwsCredentialEnvironment,
} from "./awsCredentials.js";
import { CredentialSourceError, parseHelperKey, runCredentialCommand } from "./credentialCommand.js";
import { resolveGoogleAccessToken } from "./googleAdc.js";

export { CredentialSourceError } from "./credentialCommand.js";

/** What a source produced for one request; never logged or persisted. */
export interface SourceCredential {
  readonly apiKey?: string;
  readonly aws?: { readonly accessKeyId: string; readonly secretAccessKey: string; readonly sessionToken?: string };
  readonly headers?: Readonly<Record<string, string>>;
}

export interface ProviderCredentialSourceResolver {
  resolve(input: {
    readonly providerId: string;
    readonly source: ProviderCredentialSource;
    /** The provider's saved API key; read only for AWS stored keys. */
    readonly loadStoredApiKey: () => Promise<string | undefined>;
    /** The previous credential was rejected: drop the cached one and resolve again. */
    readonly refresh?: boolean;
  }): Promise<SourceCredential>;
  /** Drops a provider's cached credential (its settings changed). */
  forget(providerId: string): void;
}

export interface ProviderCredentialSourceResolverOptions {
  readonly env?: NodeJS.ProcessEnv;
  readonly homeDir?: string;
  readonly fetch?: typeof globalThis.fetch;
  readonly now?: () => number;
  /** Tests only: the IAM Identity Center portal of a region. */
  readonly awsSsoPortalUrl?: (region: string) => string;
}

/** Temporary credentials are refreshed this long before they expire. */
const EXPIRY_MARGIN_MS = 5 * 60 * 1_000;
/** Files are read again after this long even when their credentials do not expire. */
const MAX_FILE_CACHE_MS = 15 * 60 * 1_000;

interface CacheEntry {
  readonly fingerprint: string;
  readonly value: SourceCredential;
  readonly expiresAt: number;
}

const log = createServiceLogger("provider-credential-source");

export function createProviderCredentialSourceResolver(
  options: ProviderCredentialSourceResolverOptions = {},
): ProviderCredentialSourceResolver {
  const env = options.env ?? process.env;
  const homeDir = options.homeDir ?? homedir();
  const fetchImpl = options.fetch ?? globalThis.fetch;
  const now = options.now ?? Date.now;
  const cache = new Map<string, CacheEntry>();
  const inFlight = new Map<string, { fingerprint: string; promise: Promise<CacheEntry> }>();
  const awsEnvironment: AwsCredentialEnvironment = {
    env,
    homeDir,
    fetch: fetchImpl,
    now,
    ...(options.awsSsoPortalUrl ? { ssoPortalUrl: options.awsSsoPortalUrl } : {}),
  };

  const produce = async (
    source: ProviderCredentialSource,
    loadStoredApiKey: () => Promise<string | undefined>,
  ): Promise<{ value: SourceCredential; expiresAt: number }> => {
    const start = now();
    switch (source.type) {
      case "command": {
        const output = await runCredentialCommand({
          argv: source.command,
          timeoutMs: source.timeoutMs ?? PROVIDER_KEY_HELPER_DEFAULT_TIMEOUT_MS,
          env,
          cwd: homeDir,
          label: "The API key helper",
        });
        const ttlMs = (source.ttlSeconds ?? PROVIDER_KEY_HELPER_DEFAULT_TTL_SECONDS) * 1_000;
        return { value: { apiKey: parseHelperKey(output, "The API key helper") }, expiresAt: start + ttlMs };
      }
      case "aws": {
        const credentials =
          source.keys === "profile"
            ? await resolveAwsProfileCredentials(source.profile ?? "default", awsEnvironment)
            : source.keys === "environment"
              ? resolveAwsEnvironmentCredentials(env)
              : parseStoredAwsKeys(await loadStoredApiKey());
        const limit = source.keys === "profile" ? start + MAX_FILE_CACHE_MS : start;
        const expiresAt =
          credentials.expiresAt === undefined ? limit : Math.min(limit, credentials.expiresAt - EXPIRY_MARGIN_MS);
        return {
          value: {
            aws: {
              accessKeyId: credentials.accessKeyId,
              secretAccessKey: credentials.secretAccessKey,
              ...(credentials.sessionToken ? { sessionToken: credentials.sessionToken } : {}),
            },
          },
          expiresAt,
        };
      }
      case "google-adc": {
        const token = await resolveGoogleAccessToken(source.credentialsFile, { env, homeDir, fetch: fetchImpl, now });
        return {
          value: {
            apiKey: token.accessToken,
            ...(token.quotaProject ? { headers: { "x-goog-user-project": token.quotaProject } } : {}),
          },
          expiresAt: token.expiresAt - EXPIRY_MARGIN_MS,
        };
      }
    }
  };

  return {
    async resolve({ providerId, source, loadStoredApiKey, refresh }) {
      const fingerprint = JSON.stringify(source);
      if (refresh) cache.delete(providerId);
      const cached = cache.get(providerId);
      if (cached && cached.fingerprint === fingerprint && cached.expiresAt > now()) return cached.value;
      const running = inFlight.get(providerId);
      // Concurrent requests share one helper run or token request; a refresh never reuses a run
      // that started before the rejection it reports.
      if (running && running.fingerprint === fingerprint && !refresh) return (await running.promise).value;
      const started = now();
      const promise = produce(source, loadStoredApiKey).then(
        ({ value, expiresAt }) => {
          log.info(undefined, "Provider credential source resolved", {
            event: source.type === "command" ? "provider.credential.helper" : "provider.credential.source",
            providerId,
            sourceType: source.type,
            durationMs: now() - started,
            outcome: "ok",
          });
          return { fingerprint, value, expiresAt };
        },
        (error: unknown) => {
          log.warn(undefined, "Provider credential source failed", {
            event: source.type === "command" ? "provider.credential.helper" : "provider.credential.source",
            providerId,
            sourceType: source.type,
            durationMs: now() - started,
            outcome: "failed",
          });
          throw error instanceof CredentialSourceError
            ? error
            : new CredentialSourceError("The provider's credential source failed.");
        },
      );
      const entry = { fingerprint, promise };
      inFlight.set(providerId, entry);
      try {
        const result = await promise;
        if (result.expiresAt > now()) cache.set(providerId, result);
        else cache.delete(providerId);
        return result.value;
      } finally {
        if (inFlight.get(providerId) === entry) inFlight.delete(providerId);
      }
    },
    forget(providerId) {
      cache.delete(providerId);
      inFlight.delete(providerId);
    },
  };
}
