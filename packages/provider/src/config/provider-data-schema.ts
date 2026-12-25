import { sparseShape } from "@orvlet/shared/config-schema";
import { IMAGE_DETAIL_LEVELS, REQUEST_SERVICE_TIERS } from "@orvlet/shared/model-config";
import {
  PRIVACY_FILTER_CATEGORIES,
  PRIVACY_FILTER_NEURAL_CATEGORIES,
  PRIVACY_FILTER_MAX_TERMS,
  PRIVACY_FILTER_REGION_IDS,
  PRIVACY_FILTER_TERM_MAX_LENGTH,
  PRIVACY_FILTER_TERM_MIN_LENGTH,
} from "@orvlet/shared/privacy-filter";
import { z } from "zod";
import { isLocalNetworkHost } from "./local-network-host.js";

export const providerApiTypeDataSchema = z.enum([
  "anthropic-messages",
  "openai-chat-completions",
  "openai-responses",
  // Amazon Bedrock Converse / ConverseStream (specs/cloud-provider-credentials.md).
  "bedrock-converse",
]);
/**
 * `standard-personal` providers are created and edited by the user; `builtin` providers are declared by the
 * bundled release configuration. A release that still names a retired hosted-account group fails to decode and
 * the release source falls back to the bundled configuration.
 */
export const providerGroupDataSchema = z.enum(["standard-personal", "builtin"]);
export const providerVisibilityDataSchema = z.enum(["visible", "hidden"]);
export const providerLogoDataSchema = z
  .object({ type: z.literal("builtin"), key: z.string().min(1) })
  .strict();

export const PROVIDER_RESPONSE_TIMEOUT_MIN_MS = 1_000;
export const PROVIDER_RESPONSE_TIMEOUT_MAX_MS = 24 * 60 * 60 * 1_000;
export const PROVIDER_MAX_PARALLEL_REQUESTS_MIN = 1;
export const PROVIDER_MAX_PARALLEL_REQUESTS_MAX = 64;

const nonBlankRequiredString = z.string().refine((value) => value.trim().length > 0, {
  message: "Required configuration must not be empty",
  params: { configIssueCode: "required-field-missing" },
});

/** Most keys a credential pool holds, Key 1 included (specs/credential-pools.md). */
export const PROVIDER_KEY_POOL_MAX_KEYS = 16;
export const PROVIDER_KEY_POOL_STRATEGIES = ["round-robin", "fill-first"] as const;
export const providerKeyPoolStrategySchema = z.enum(PROVIDER_KEY_POOL_STRATEGIES);
export type ProviderKeyPoolStrategy = z.infer<typeof providerKeyPoolStrategySchema>;
/** Opaque pool key id; never derived from the key value. */
export const PROVIDER_POOL_KEY_ID_PATTERN = /^k-[0-9a-f]{12}$/u;
const providerPoolKeyHintSchema = z.string().regex(/^….{4}$/u);

/**
 * One additional key of a credential pool. `apiKey` is a transient write input only (a new or
 * replaced value); stored files, views and registry projections never carry it.
 */
export const providerPoolKeyDataSchema = z
  .object({
    id: z.string().regex(PROVIDER_POOL_KEY_ID_PATTERN).optional(),
    hint: providerPoolKeyHintSchema.nullable().optional(),
    apiKey: z.string().min(1).nullable().optional(),
  })
  .strict();
export const providerKeyPoolDataSchema = z
  .object({
    strategy: providerKeyPoolStrategySchema,
    primaryHint: providerPoolKeyHintSchema.nullable().optional(),
    keys: z
      .array(providerPoolKeyDataSchema)
      .max(PROVIDER_KEY_POOL_MAX_KEYS - 1)
      .readonly(),
  })
  .strict();

/** Most other providers one local endpoint pool may name (specs/ollama-endpoint-pools.md). */
export const PROVIDER_ENDPOINT_POOL_MAX_MEMBERS = 16;
/**
 * Other saved local providers that serve the same model identifiers as this provider
 * (specs/ollama-endpoint-pools.md). Membership only; each member keeps its own endpoint and
 * credential. Metadata, never a secret.
 */
/** Largest share of new requests a pool canary may receive (specs/ollama-endpoint-pools.md). */
export const PROVIDER_ENDPOINT_CANARY_MAX_PERCENT = 50;
export const providerEndpointPoolDataSchema = z
  .object({
    providerIds: z
      .array(z.string().trim().min(1).max(200))
      .max(PROVIDER_ENDPOINT_POOL_MAX_MEMBERS)
      .readonly(),
    // An explicitly selected member that receives a bounded share of new requests
    // (specs/ollama-endpoint-pools.md, "Circuit and canary").
    canary: z
      .object({
        providerId: z.string().trim().min(1).max(200),
        percent: z.number().int().min(1).max(PROVIDER_ENDPOINT_CANARY_MAX_PERCENT),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict()
  .refine((pool) => !pool.canary || pool.providerIds.includes(pool.canary.providerId), {
    message: "The canary must be one of the pool's endpoints",
    path: ["canary", "providerId"],
  });

/** Most accounts one provider holds (specs/provider-account-switcher.md). */
export const PROVIDER_ACCOUNT_MAX = 16;
/** Opaque account id; never derived from a key. */
export const PROVIDER_ACCOUNT_ID_PATTERN = /^a-[0-9a-f]{12}$/u;
const providerCredentialRefSchema = z
  .string()
  .regex(/^provider:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);

/**
 * One account of a provider: a name and the non-secret facts of its saved credential. The key and
 * header values live only in the credential store under `credentialRef`.
 */
export const providerAccountEntryDataSchema = z
  .object({
    id: z.string().regex(PROVIDER_ACCOUNT_ID_PATTERN),
    name: z.string().trim().min(1).max(64),
    credentialRef: providerCredentialRefSchema.nullable().optional(),
    hasApiKey: z.boolean().optional(),
    headerNames: z.array(z.string().min(1)).readonly().nullable().optional(),
    hint: providerPoolKeyHintSchema.nullable().optional(),
  })
  .strict();
export const providerAccountsDataSchema = z
  .object({
    activeId: z.string().regex(PROVIDER_ACCOUNT_ID_PATTERN),
    entries: z.array(providerAccountEntryDataSchema).min(1).max(PROVIDER_ACCOUNT_MAX).readonly(),
  })
  .strict()
  .superRefine((accounts, context) => {
    const ids = accounts.entries.map((entry) => entry.id);
    if (new Set(ids).size !== ids.length) {
      context.addIssue({ code: "custom", path: ["entries"], message: "Account ids must be unique" });
    }
    if (!ids.includes(accounts.activeId)) {
      context.addIssue({ code: "custom", path: ["activeId"], message: "The active account must be one of the accounts" });
    }
  });

/** Limits of an API key helper command (specs/cloud-provider-credentials.md, "API key helper"). */
export const PROVIDER_KEY_HELPER_DEFAULT_TTL_SECONDS = 300;
export const PROVIDER_KEY_HELPER_MAX_TTL_SECONDS = 86_400;
export const PROVIDER_KEY_HELPER_DEFAULT_TIMEOUT_MS = 15_000;
export const PROVIDER_KEY_HELPER_MIN_TIMEOUT_MS = 1_000;
export const PROVIDER_KEY_HELPER_MAX_TIMEOUT_MS = 120_000;
export const PROVIDER_KEY_HELPER_MAX_ARGS = 32;
/** An AWS region name such as `us-east-1` or `us-gov-west-1`. */
export const AWS_REGION_PATTERN = /^[a-z]{2}(?:-[a-z]+)+-\d{1,2}$/u;
/** An AWS profile name as the AWS CLI accepts it in the shared files. */
export const AWS_PROFILE_NAME_PATTERN = /^[A-Za-z0-9_.+=,@-]{1,128}$/u;

export const providerKeyHelperSourceDataSchema = z
  .object({
    type: z.literal("command"),
    command: z
      .array(z.string().min(1).max(4096))
      .min(1)
      .max(PROVIDER_KEY_HELPER_MAX_ARGS)
      .readonly()
      .refine((argv) => argv[0] !== undefined && argv[0].trim() === argv[0], {
        message: "The helper program must not start or end with spaces",
      }),
    ttlSeconds: z.number().int().min(0).max(PROVIDER_KEY_HELPER_MAX_TTL_SECONDS).optional(),
    timeoutMs: z
      .number()
      .int()
      .min(PROVIDER_KEY_HELPER_MIN_TIMEOUT_MS)
      .max(PROVIDER_KEY_HELPER_MAX_TIMEOUT_MS)
      .optional(),
  })
  .strict();
export const providerAwsSourceDataSchema = z
  .object({
    type: z.literal("aws"),
    region: z.string().regex(AWS_REGION_PATTERN, "Enter an AWS region such as us-east-1"),
    keys: z.enum(["profile", "environment", "stored"]),
    profile: z.string().regex(AWS_PROFILE_NAME_PATTERN).optional(),
  })
  .strict();
export const providerGoogleAdcSourceDataSchema = z
  .object({
    type: z.literal("google-adc"),
    credentialsFile: z
      .string()
      .max(4096)
      .refine((path) => path.startsWith("/"), { message: "Use an absolute file path" })
      .optional(),
  })
  .strict();
/**
 * Where a provider's credential comes from instead of a saved key
 * (specs/cloud-provider-credentials.md). Configuration only; never a secret.
 */
export const providerCredentialSourceDataSchema = z.discriminatedUnion("type", [
  providerKeyHelperSourceDataSchema,
  providerAwsSourceDataSchema,
  providerGoogleAdcSourceDataSchema,
]);
export type ProviderCredentialSource = z.infer<typeof providerCredentialSourceDataSchema>;
export type ProviderCredentialSourceType = ProviderCredentialSource["type"];

export const apiKeyAccessDataSchema = z
  .object({
    type: z.literal("api-key"),
    // Values are accepted only as legacy data or transient credential mutation inputs.
    apiKey: z.string().nullable().optional(),
    credentialRef: providerCredentialRefSchema.nullable().optional(),
    hasApiKey: z.boolean().optional(),
    apiKeyManagementUrl: z.string().url().nullable().optional(),
    // A template for a local runtime that always needs a key sets this, so the key field is not
    // labelled optional just because the endpoint is on this Mac. It does not block saving.
    apiKeyRequired: z.boolean().nullable().optional(),
    // Plain-English note on where the runtime shows its key (template metadata, never a secret).
    apiKeyHint: z.string().max(500).nullable().optional(),
    // Additional keys of the same provider (specs/credential-pools.md): metadata only.
    keyPool: providerKeyPoolDataSchema.nullable().optional(),
    // A helper command, AWS credentials or Google ADC instead of a saved key
    // (specs/cloud-provider-credentials.md). Null removes it.
    credentialSource: providerCredentialSourceDataSchema.nullable().optional(),
    // Named accounts of this provider, the active one mirrored in the fields above
    // (specs/provider-account-switcher.md): metadata only. Null removes them.
    accounts: providerAccountsDataSchema.nullable().optional(),
    // Other local providers that share this provider's model identifiers
    // (specs/ollama-endpoint-pools.md): membership only. Null removes the pool.
    endpointPool: providerEndpointPoolDataSchema.nullable().optional(),
  })
  .strict();
export const completeApiKeyAccessDataSchema = apiKeyAccessDataSchema.extend({
  apiKey: z.string().optional().nullable(),
});

export const providerAccessDataSchema = z.discriminatedUnion("type", [apiKeyAccessDataSchema]);
const completeProviderAccessDataSchema = z.discriminatedUnion("type", [
  completeApiKeyAccessDataSchema,
]);

/** The ways a runtime accepts a prompt cache key; see `resolvePromptCacheKeyRequest` in the model adapter. */
export const PROVIDER_PROMPT_CACHE_KEY_MODES = [
  "prompt_cache_key",
  "mtplx-session-header",
  "llama-cpp-slot",
] as const;
export const providerPromptCacheKeyModeSchema = z.enum(PROVIDER_PROMPT_CACHE_KEY_MODES);
export type ProviderPromptCacheKeyMode = z.infer<typeof providerPromptCacheKeyModeSchema>;

/**
 * Per-provider privacy filter (specs/privacy-filter.md): off unless `enabled`; applies only to an
 * endpoint that is not on this Mac or the local network, or one marked `endpointLocality: "remote"`.
 */
export const providerPrivacyFilterDataSchema = z
  .object({
    enabled: z.boolean(),
    /** Regions whose identifier presets are on (specs/privacy-filter.md, "Regional presets"). */
    regions: z.array(z.enum(PRIVACY_FILTER_REGION_IDS)).max(8).readonly().nullable().optional(),
    categories: z.array(z.enum(PRIVACY_FILTER_CATEGORIES)).readonly().nullable().optional(),
    terms: z
      .array(z.string().trim().min(PRIVACY_FILTER_TERM_MIN_LENGTH).max(PRIVACY_FILTER_TERM_MAX_LENGTH))
      .max(PRIVACY_FILTER_MAX_TERMS)
      .readonly()
      .nullable()
      .optional(),
    endpointLocality: z.enum(["remote"]).nullable().optional(),
    // The optional local neural lane (specs/privacy-filter.md, "Neural detection").
    neural: z
      .object({
        enabled: z.boolean(),
        /** Absolute folder of a BERT token-classification checkpoint the Orvlet Engine runs. */
        checkpoint: z.string().min(2).max(2000).refine((value) => value.startsWith("/"), "Use an absolute folder."),
        /** The Orvlet Engine provider that runs it; absent means the Orvlet Engine provider. */
        engineProviderId: z.string().min(1).max(200).nullable().optional(),
        categories: z.array(z.enum(PRIVACY_FILTER_NEURAL_CATEGORIES)).readonly().nullable().optional(),
        minScore: z.number().min(0.3).max(0.99).nullable().optional(),
        /** Refuse the request instead of sending it with deterministic masking when the lane cannot run. */
        requireDetection: z.boolean().nullable().optional(),
      })
      .strict()
      .nullable()
      .optional(),
  })
  .strict();
export type ProviderPrivacyFilterConfig = z.infer<typeof providerPrivacyFilterDataSchema>;
/** Optional request options (specs/cloud-provider-credentials.md, "Request options"). */
export const PROVIDER_SERVICE_TIERS = REQUEST_SERVICE_TIERS;
export const PROVIDER_VERBOSITY_LEVELS = ["low", "medium", "high"] as const;
export const PROVIDER_REASONING_SUMMARY_LEVELS = ["auto", "concise", "detailed"] as const;
export const PROVIDER_IMAGE_DETAIL_LEVELS = IMAGE_DETAIL_LEVELS;
/** Prompt cache retention (specs/provider-cache-controls.md, "Retention"). */
export const PROVIDER_PROMPT_CACHE_RETENTION_LEVELS = ["standard", "extended"] as const;
/** Stateless Responses turns (specs/openai-responses-stateless-reasoning.md). */
export const PROVIDER_RESPONSE_STORAGE_MODES = ["off"] as const;
/** Responses WebSocket mode (specs/openai-responses-websocket.md). */
export const PROVIDER_RESPONSES_TRANSPORTS = ["websocket"] as const;
/**
 * Hosted Responses tools the user explicitly selected for this provider
 * (specs/openai-responses-hosted-tools.md). Each entry is consent for that tool only; the scope it
 * names (vector stores, uploaded file ids) is the only data the provider may use. Only an
 * `openai-responses` provider sends them; nothing local is uploaded.
 */
export const providerHostedToolsDataSchema = z
  .object({
    webSearch: z.boolean().optional(),
    fileSearch: z.object({ vectorStoreIds: z.array(z.string().min(1).max(200)).min(1).max(16) }).strict().optional(),
    codeInterpreter: z.object({ fileIds: z.array(z.string().min(1).max(200)).max(32).optional() }).strict().optional(),
    imageGeneration: z.boolean().optional(),
    /** Long hosted calls may run as background responses that are polled and can be resumed. */
    background: z.boolean().optional(),
  })
  .strict();
export type ProviderHostedTools = z.infer<typeof providerHostedToolsDataSchema>;

/** Standalone web search endpoint a custom provider declares (specs/web-search.md). Declaring does not enable it. */
export const providerStandaloneWebSearchDataSchema = z
  .object({
    url: z
      .string()
      .max(2048)
      .refine((value) => {
        try {
          const url = new URL(value);
          return (url.protocol === "http:" || url.protocol === "https:") && !url.username && !url.password;
        } catch {
          return false;
        }
      }, "Use an http or https URL without user information."),
  })
  .strict();
export type ProviderStandaloneWebSearch = z.infer<typeof providerStandaloneWebSearchDataSchema>;

export const providerRequestOptionsDataSchema = z
  .object({
    serviceTier: z.enum(PROVIDER_SERVICE_TIERS).optional(),
    verbosity: z.enum(PROVIDER_VERBOSITY_LEVELS).optional(),
    reasoningSummary: z.enum(PROVIDER_REASONING_SUMMARY_LEVELS).optional(),
    // Image detail of image inputs (specs/model-capability-lifecycle.md "Image detail").
    imageDetail: z.enum(PROVIDER_IMAGE_DETAIL_LEVELS).optional(),
    // Prompt cache retention; sent only to OpenAI's and Anthropic's own APIs
    // (specs/provider-cache-controls.md, "Retention").
    promptCacheRetention: z.enum(PROVIDER_PROMPT_CACHE_RETENTION_LEVELS).optional(),
    // `store: false` on every Responses request, with opaque reasoning items replayed
    // (specs/openai-responses-stateless-reasoning.md).
    responseStorage: z.enum(PROVIDER_RESPONSE_STORAGE_MODES).optional(),
    // Streamed Responses requests over one persistent WebSocket per task
    // (specs/openai-responses-websocket.md).
    responsesTransport: z.enum(PROVIDER_RESPONSES_TRANSPORTS).optional(),
  })
  .strict();
export type ProviderRequestOptions = z.infer<typeof providerRequestOptionsDataSchema>;

export const completeProviderApiDataSchema = z
  .object({
    type: providerApiTypeDataSchema,
    baseUrl: nonBlankRequiredString.pipe(z.string().url()),
    headers: z.record(z.string(), z.string()).readonly().nullable().optional(),
    headerNames: z.array(z.string().min(1)).readonly().nullable().optional(),
    // Streaming stall bound (first event and between events). Absent: the runtime default for the
    // endpoint (longer for this Mac and the local network). Null clears a personal override.
    responseTimeoutMs: z
      .number()
      .int()
      .min(PROVIDER_RESPONSE_TIMEOUT_MIN_MS)
      .max(PROVIDER_RESPONSE_TIMEOUT_MAX_MS)
      .nullable()
      .optional(),
    // How many subagents, workflow actors and attempts may use the provider at once
    // (specs/provider-neutral-models.md "Parallel requests"). Absent: no limit. Null clears it.
    maxParallelRequests: z
      .number()
      .int()
      .min(PROVIDER_MAX_PARALLEL_REQUESTS_MIN)
      .max(PROVIDER_MAX_PARALLEL_REQUESTS_MAX)
      .nullable()
      .optional(),
    // How the provider's runtime accepts a per-session prompt cache key
    // (specs/provider-neutral-models.md "Prompt cache keys"). Declared by builtin templates of
    // runtimes known to accept it; absent sends nothing.
    promptCacheKey: providerPromptCacheKeyModeSchema.nullable().optional(),
    // Redaction of secrets and personal data before requests leave this Mac (specs/privacy-filter.md).
    // Absent: off. Null clears a personal override.
    privacyFilter: providerPrivacyFilterDataSchema.nullable().optional(),
    // Mutual TLS client certificate and key file paths for Anthropic-compatible endpoints
    // (specs/provider-mtls.md). Both or neither; null clears.
    clientCertFile: z.string().min(1).nullable().optional(),
    clientKeyFile: z.string().min(1).nullable().optional(),
    // Speed, answer length and reasoning summary; sent only where the API accepts them. Null clears.
    requestOptions: providerRequestOptionsDataSchema.nullable().optional(),
    // Explicitly selected hosted Responses tools (specs/openai-responses-hosted-tools.md). Null clears.
    hostedTools: providerHostedToolsDataSchema.nullable().optional(),
    standaloneWebSearch: providerStandaloneWebSearchDataSchema.nullable().optional(),
  })
  .strict();
export const providerApiDataSchema = z
  .object({
    ...sparseShape(completeProviderApiDataSchema.shape),
    baseUrl: z.string().url().nullable().optional(),
  })
  .strict();
// Personal permissions remain in the editing endpoint; the complete schema rejects them and only affects Provider access.
export const personalProviderApiDataSchema = providerApiDataSchema.extend({
  baseUrl: z.string().nullable().optional(),
});

const modelIdsDataSchema = z.array(z.string().min(1)).readonly().nullable().optional();
export const providerConfigDataSchema = z
  .object({
    group: providerGroupDataSchema.nullable().optional(),
    logo: providerLogoDataSchema.nullable().optional(),
    access: providerAccessDataSchema.nullable().optional(),
    api: providerApiDataSchema.nullable().optional(),
    builtinModelIds: modelIdsDataSchema,
    personalModelIds: modelIdsDataSchema,
    modelOrder: modelIdsDataSchema,
    visibility: providerVisibilityDataSchema.nullable().optional(),
  })
  .strict();
export const completeProviderConfigDataSchema = providerConfigDataSchema
  .extend({
    group: providerGroupDataSchema,
    access: completeProviderAccessDataSchema,
    api: completeProviderApiDataSchema,
  })
  .superRefine((config, context) => {
    if (config.access.accounts && (config.access.keyPool || config.access.credentialSource)) {
      context.addIssue({
        code: "custom",
        path: ["access", "accounts"],
        message: PROVIDER_ACCOUNTS_CONFLICT_MESSAGE,
      });
      return;
    }
    const source = config.access.credentialSource;
    if (source) {
      const issue = credentialSourceIssue(source.type, config.api.type, Boolean(config.access.keyPool));
      if (issue) {
        context.addIssue({
          code: "custom",
          path: ["access", "credentialSource"],
          message: issue,
        });
        return;
      }
      // Stored AWS keys are the provider's saved credential; every other source produces its own.
      if (!(source.type === "aws" && source.keys === "stored")) return;
    }
    const hasTransientCredential =
      Boolean(config.access.apiKey?.trim()) || Object.keys(config.api.headers ?? {}).length > 0;
    const hasSavedCredential =
      Boolean(config.access.credentialRef) &&
      (config.access.hasApiKey === true || (config.api.headerNames?.length ?? 0) > 0);
    if (hasTransientCredential || hasSavedCredential) return;
    let url: URL;
    try {
      url = new URL(config.api.baseUrl);
    } catch {
      return;
    } // The base URL schema owns this error.
    // Local runtimes (Ollama, llama-server, LM Studio and similar) serve every supported API type and often
    // run on another machine on the user's network; they need no key, and none is invented for them.
    const keylessLocalEndpoint =
      config.access.type === "api-key" &&
      (url.protocol === "http:" || url.protocol === "https:") &&
      isLocalNetworkHost(url.hostname);
    if (!keylessLocalEndpoint)
      context.addIssue({
        code: "custom",
        path: ["access", "apiKey"],
        message:
          "An API key or custom authentication header is required except for a provider on this Mac or your local network",
        params: { configIssueCode: "required-field-missing" },
      });
  });

export const PROVIDER_ACCOUNTS_CONFLICT_MESSAGE =
  "Accounts cannot be combined with additional keys or a credential source. Remove one of them.";

/** Why a credential source cannot be used with this provider, or undefined when it can. */
export function credentialSourceIssue(
  sourceType: ProviderCredentialSourceType,
  apiType: z.infer<typeof providerApiTypeDataSchema>,
  hasKeyPool: boolean,
): string | undefined {
  if (hasKeyPool) {
    return "A credential pool cannot be combined with a credential source. Remove the additional keys or the credential source.";
  }
  if (sourceType === "aws" && apiType !== "bedrock-converse" && apiType !== "anthropic-messages") {
    return "AWS credentials work only with the Bedrock Converse or Anthropic Messages API format.";
  }
  if (
    sourceType === "google-adc" &&
    apiType !== "anthropic-messages" &&
    apiType !== "openai-chat-completions"
  ) {
    return "Google Application Default Credentials work only with the Anthropic Messages or Chat Completions API format.";
  }
  return undefined;
}

export const providerTemplateNameMapDataSchema = z
  .object({
    "zh-CN": z.string().min(1).optional(),
    "en-US": z.string().min(1).optional(),
  })
  .strict();
export const providerTemplateDataSchema = z
  .object({
    templateId: z.string().min(1),
    templateNameMap: providerTemplateNameMapDataSchema,
    config: providerConfigDataSchema,
  })
  .strict();
