// Optional provider request options (specs/cloud-provider-credentials.md, "Request options") and a
// model's own declaration of what it accepts (specs/model-capability-lifecycle.md). One pure mapping
// serves the model adapter, which writes the fields into the request body, the provider card and
// the model editor, which explain which choices are not sent.

import type { ModelRequestControls } from "@orvlet/shared/model-config";
import type {
  ProviderCredentialSourceType,
  ProviderRequestOptions,
} from "./provider-data-schema.js";
import type { ProviderApiType } from "./provider-config.js";
import { isLocalNetworkProviderBaseUrl } from "./provider-response-timeout.js";
import { PROMPT_CACHE_RETENTION_NOT_SENT, promptCacheRetentionField } from "./provider-cache-retention.js";

export { PROMPT_CACHE_RETENTION_NOT_SENT, promptCacheRetentionVendor } from "./provider-cache-retention.js";

export type ProviderRequestOptionName = keyof ProviderRequestOptions;

/** One request body field an option sets. */
export interface ProviderRequestOptionField {
  readonly option: ProviderRequestOptionName;
  /**
   * Path of the field in the JSON request body. With a `target` it is the path inside each image
   * part (`detail` on a Responses `input_image`, `image_url.detail` on a Chat Completions
   * `image_url` part).
   */
  readonly path: readonly string[];
  readonly value: string;
  /** The field is written only when the body already has an object at this path. */
  readonly onlyWhenPresent?: readonly string[];
  /**
   * Written into every image part of the request instead of the body itself, or into every
   * Anthropic `cache_control` mark of the body (specs/provider-cache-controls.md, "Retention").
   */
  readonly target?: "responses-image-parts" | "chat-image-parts" | "anthropic-cache-marks";
}

export interface ProviderRequestOptionIgnored {
  readonly option: ProviderRequestOptionName;
  /** Plain-English note for the provider card and the runtime log. */
  readonly message: string;
}

export interface ProviderRequestOptionMapping {
  readonly fields: readonly ProviderRequestOptionField[];
  readonly ignored: readonly ProviderRequestOptionIgnored[];
}

export const PROVIDER_REQUEST_OPTION_LABELS: Readonly<Record<ProviderRequestOptionName, string>> = {
  serviceTier: "speed",
  verbosity: "answer length",
  reasoningSummary: "reasoning summary",
  imageDetail: "image detail",
  promptCacheRetention: "prompt cache retention",
  responseStorage: "response storage",
  responsesTransport: "Responses transport",
};

/** The card's names of each option's values (the same words as the provider card's selects). */
export const PROVIDER_REQUEST_OPTION_VALUE_LABELS: {
  readonly [K in ProviderRequestOptionName]-?: Readonly<Record<NonNullable<ProviderRequestOptions[K]>, string>>;
} = {
  serviceTier: { priority: "Fast", default: "Standard", flex: "Economy", ultrafast: "Ultrafast" },
  verbosity: { low: "Short", medium: "Medium", high: "Long" },
  reasoningSummary: { auto: "Automatic", concise: "Concise", detailed: "Detailed" },
  imageDetail: { auto: "Automatic", low: "Low", high: "High", original: "Original" },
  promptCacheRetention: { standard: "Standard", extended: "Extended" },
  responseStorage: { off: "Off (stateless)" },
  responsesTransport: { websocket: "WebSocket" },
};

/** `Speed Fast`, `Answer length Short`, ... for notes, reports and error messages. */
export function describeProviderRequestOptionValue(option: ProviderRequestOptionName, value: string): string {
  const label = PROVIDER_REQUEST_OPTION_LABELS[option];
  const valueLabel = (PROVIDER_REQUEST_OPTION_VALUE_LABELS[option] as Record<string, string>)[value] ?? value;
  return `${label.charAt(0).toUpperCase()}${label.slice(1)} ${valueLabel}`;
}

type Endpoint =
  | "responses"
  | "chat-completions"
  | "vertex-chat-completions"
  | "anthropic-messages"
  | "bedrock-anthropic-messages"
  | "vertex-anthropic-messages"
  | "bedrock-converse";

const ENDPOINT_LABELS: Readonly<Record<Endpoint, string>> = {
  responses: "the Responses API",
  "chat-completions": "the Chat Completions API",
  "vertex-chat-completions": "Chat Completions on Vertex AI",
  "anthropic-messages": "the Anthropic Messages API",
  "bedrock-anthropic-messages": "Anthropic Messages on Bedrock",
  "vertex-anthropic-messages": "Anthropic Messages on Vertex AI",
  "bedrock-converse": "Bedrock Converse",
};

function endpointOf(
  apiType: ProviderApiType,
  sourceType: ProviderCredentialSourceType | undefined,
): Endpoint {
  switch (apiType) {
    case "openai-responses":
      return "responses";
    case "openai-chat-completions":
      return sourceType === "google-adc" ? "vertex-chat-completions" : "chat-completions";
    case "anthropic-messages":
      return sourceType === "aws"
        ? "bedrock-anthropic-messages"
        : sourceType === "google-adc"
          ? "vertex-anthropic-messages"
          : "anthropic-messages";
    case "bedrock-converse":
      return "bedrock-converse";
  }
}

/** The endpoint a provider's requests go to, in plain English (for notes and logs). */
export function describeProviderRequestEndpoint(
  apiType: ProviderApiType,
  sourceType?: ProviderCredentialSourceType,
): string {
  return ENDPOINT_LABELS[endpointOf(apiType, sourceType)];
}

function serviceTierField(
  endpoint: Endpoint,
  tier: NonNullable<ProviderRequestOptions["serviceTier"]>,
): ProviderRequestOptionField | undefined {
  // Ultrafast is OpenAI's Responses-only tier; every other endpoint reports it as not sent.
  if (tier === "ultrafast" && endpoint !== "responses") return undefined;
  switch (endpoint) {
    case "responses":
    case "chat-completions":
      return { option: "serviceTier", path: ["service_tier"], value: tier };
    case "anthropic-messages":
      // Anthropic's tiers: `auto` uses priority capacity when available; `standard_only` never does.
      if (tier === "flex") return undefined;
      return {
        option: "serviceTier",
        path: ["service_tier"],
        value: tier === "priority" ? "auto" : "standard_only",
      };
    case "bedrock-converse":
      return { option: "serviceTier", path: ["serviceTier", "type"], value: tier };
    default:
      return undefined;
  }
}

function verbosityFields(
  endpoint: Endpoint,
  verbosity: NonNullable<ProviderRequestOptions["verbosity"]>,
): readonly ProviderRequestOptionField[] {
  switch (endpoint) {
    case "responses":
      // `text.format` is optional in the Responses API (plain text by default), but some
      // OpenAI-compatible servers (LM Studio) refuse a `text` object without it, so the documented
      // default is written too. A format the request already sets (structured output) is kept.
      return [
        { option: "verbosity", path: ["text", "verbosity"], value: verbosity },
        { option: "verbosity", path: ["text", "format", "type"], value: "text" },
      ];
    case "chat-completions":
      return [{ option: "verbosity", path: ["verbosity"], value: verbosity }];
    default:
      return [];
  }
}

function reasoningSummaryField(
  endpoint: Endpoint,
  summary: NonNullable<ProviderRequestOptions["reasoningSummary"]>,
): ProviderRequestOptionField | undefined {
  if (endpoint !== "responses") return undefined;
  return {
    option: "reasoningSummary",
    path: ["reasoning", "summary"],
    value: summary,
    onlyWhenPresent: ["reasoning"],
  };
}

function imageDetailField(
  endpoint: Endpoint,
  detail: NonNullable<ProviderRequestOptions["imageDetail"]>,
): ProviderRequestOptionField | undefined {
  switch (endpoint) {
    case "responses":
      return { option: "imageDetail", path: ["detail"], value: detail, target: "responses-image-parts" };
    case "chat-completions":
      return { option: "imageDetail", path: ["image_url", "detail"], value: detail, target: "chat-image-parts" };
    default:
      return undefined;
  }
}

function modelName(modelId: string | undefined): string {
  return modelId ? `"${modelId}"` : "This model";
}

/**
 * The note for an option the API format accepts but the model's declaration does not
 * (specs/model-capability-lifecycle.md "Request mapping"), or undefined when the model accepts it
 * or declares nothing about it.
 */
function modelDeclarationNote(
  option: ProviderRequestOptionName,
  value: string,
  controls: ModelRequestControls | null | undefined,
  modelId: string | undefined,
): string | undefined {
  if (!controls) return undefined;
  const model = modelName(modelId);
  const valueLabel = (PROVIDER_REQUEST_OPTION_VALUE_LABELS[option] as Record<string, string>)[value] ?? value;
  switch (option) {
    case "serviceTier":
      return controls.serviceTiers && !(controls.serviceTiers as readonly string[]).includes(value)
        ? `Not sent: ${model} does not offer ${valueLabel} speed on this provider (model settings).`
        : undefined;
    case "verbosity":
      return controls.verbosity === false
        ? `Not sent: ${model} does not accept an answer length on this provider (model settings).`
        : undefined;
    case "reasoningSummary":
      return controls.reasoningSummary === false
        ? `Not sent: ${model} does not accept a reasoning summary on this provider (model settings).`
        : undefined;
    case "imageDetail":
      return controls.imageDetail && !(controls.imageDetail as readonly string[]).includes(value)
        ? `Not sent: ${model} does not accept ${valueLabel} image detail on this provider (model settings).`
        : undefined;
    case "promptCacheRetention":
    case "responseStorage":
    case "responsesTransport":
      return undefined;
  }
}

export const ULTRAFAST_LOCAL_NOTE =
  "Not sent: Ultrafast is a cloud tier, and this provider runs on this Mac or the local network.";

/** A speed tier sold by a cloud provider means nothing to a server on this Mac or the local network. */
export function localSpeedNote(valueLabel: string): string {
  return `Not sent: ${valueLabel} speed is a cloud provider's processing tier, and this provider runs on this Mac or the local network; its speed is this computer's. If this endpoint forwards to a cloud provider, list the speed in the model's offered speeds (model settings).`;
}

/**
 * Speed values worth offering for a provider: Ultrafast only for a cloud Responses endpoint
 * (specs/cloud-provider-credentials.md, "Request options").
 */
export function offersUltrafastSpeed(input: {
  readonly apiType: ProviderApiType;
  readonly credentialSourceType?: ProviderCredentialSourceType;
  readonly baseUrl?: string | null;
}): boolean {
  return endpointOf(input.apiType, input.credentialSourceType) === "responses" && !isLocalNetworkProviderBaseUrl(input.baseUrl);
}

/**
 * Maps the chosen options to request body fields for a provider's API format and endpoint. An
 * option the endpoint does not accept is returned in `ignored` and never sent.
 */
export function mapProviderRequestOptions(input: {
  readonly apiType: ProviderApiType;
  readonly credentialSourceType?: ProviderCredentialSourceType;
  readonly options: ProviderRequestOptions | null | undefined;
  /** The provider's endpoint; Ultrafast is never sent to one on this Mac or the local network. */
  readonly baseUrl?: string | null;
  /**
   * What the model declares it accepts on this provider (specs/model-capability-lifecycle.md);
   * applied after the API format. Absent: the API format decides alone.
   */
  readonly modelControls?: ModelRequestControls | null;
  /** The model's id, named in the model declaration notes. */
  readonly modelId?: string;
}): ProviderRequestOptionMapping {
  const baseOptions = input.options ?? {};
  // A model's own retention (specs/prompt-cache-ttl-row2695.md) wins over the provider's.
  const options: ProviderRequestOptions = input.modelControls?.promptCacheRetention
    ? { ...baseOptions, promptCacheRetention: input.modelControls.promptCacheRetention }
    : baseOptions;
  const endpoint = endpointOf(input.apiType, input.credentialSourceType);
  if (options.serviceTier === "ultrafast" && endpoint === "responses" && isLocalNetworkProviderBaseUrl(input.baseUrl)) {
    const { serviceTier: _local, ...rest } = options;
    const mapped = mapProviderRequestOptions({ ...input, options: rest });
    return { fields: mapped.fields, ignored: [{ option: "serviceTier", message: ULTRAFAST_LOCAL_NOTE }, ...mapped.ignored] };
  }
  if (
    options.serviceTier &&
    isLocalNetworkProviderBaseUrl(input.baseUrl) &&
    !(input.modelControls?.serviceTiers as readonly string[] | undefined)?.includes(options.serviceTier)
  ) {
    // Never promise a provider's speed for a model on this Mac (specs/model-capability-lifecycle.md
    // "Speeds on this Mac"); only an explicit declaration (a forwarding proxy) sends one.
    const { serviceTier, ...rest } = options;
    const mapped = mapProviderRequestOptions({ ...input, options: rest });
    const label = PROVIDER_REQUEST_OPTION_VALUE_LABELS.serviceTier[serviceTier];
    return { fields: mapped.fields, ignored: [{ option: "serviceTier", message: localSpeedNote(label) }, ...mapped.ignored] };
  }
  const fields: ProviderRequestOptionField[] = [];
  const ignored: ProviderRequestOptionIgnored[] = [];
  const note = (option: ProviderRequestOptionName, detail?: string) =>
    ignored.push({
      option,
      message:
        detail ??
        `Not sent: ${ENDPOINT_LABELS[endpoint]} has no ${PROVIDER_REQUEST_OPTION_LABELS[option]} setting.`,
    });
  // The API format accepts the option; the model's own declaration may still refuse it.
  const accept = (
    option: ProviderRequestOptionName,
    value: string,
    accepted: readonly ProviderRequestOptionField[],
  ) => {
    const refusal = modelDeclarationNote(option, value, input.modelControls, input.modelId);
    if (refusal) note(option, refusal);
    else fields.push(...accepted);
  };
  if (options.serviceTier) {
    const field = serviceTierField(endpoint, options.serviceTier);
    if (field) accept("serviceTier", options.serviceTier, [field]);
    else if (options.serviceTier === "ultrafast" && endpoint !== "vertex-chat-completions") {
      note("serviceTier", `Not sent: ${ENDPOINT_LABELS[endpoint]} has no Ultrafast speed.`);
    } else if (endpoint === "anthropic-messages") {
      note("serviceTier", "Not sent: the Anthropic Messages API has no Economy speed.");
    } else note("serviceTier");
  }
  if (options.verbosity) {
    const verbosity = verbosityFields(endpoint, options.verbosity);
    if (verbosity.length > 0) accept("verbosity", options.verbosity, verbosity);
    else note("verbosity");
  }
  if (options.reasoningSummary) {
    const field = reasoningSummaryField(endpoint, options.reasoningSummary);
    if (field) accept("reasoningSummary", options.reasoningSummary, [field]);
    else note("reasoningSummary");
  }
  if (options.imageDetail) {
    const field = imageDetailField(endpoint, options.imageDetail);
    if (field) accept("imageDetail", options.imageDetail, [field]);
    else note("imageDetail");
  }
  if (options.promptCacheRetention) {
    const field = promptCacheRetentionField(
      endpoint === "responses" || endpoint === "chat-completions"
        ? "openai-api"
        : endpoint === "anthropic-messages"
          ? "anthropic-messages"
          : "other",
      input.baseUrl,
      options.promptCacheRetention,
    );
    if (field) accept("promptCacheRetention", options.promptCacheRetention, [field]);
    else note("promptCacheRetention", PROMPT_CACHE_RETENTION_NOT_SENT(ENDPOINT_LABELS[endpoint]));
  }
  // Neither option is a body field: the model adapter sets `store: false` through the SDK, which
  // then replays reasoning items in full (specs/openai-responses-stateless-reasoning.md), and opens
  // the WebSocket in place of HTTP (specs/openai-responses-websocket.md).
  if (options.responseStorage && endpoint !== "responses") note("responseStorage");
  if (options.responsesTransport && endpoint !== "responses") note("responsesTransport");
  return { fields, ignored };
}

/** The Responses request options that change how the adapter talks to the endpoint. */
export function responsesSessionOptions(input: {
  readonly apiType: ProviderApiType;
  readonly options: ProviderRequestOptions | null | undefined;
}): { readonly stateless: boolean; readonly webSocket: boolean } {
  const responses = input.apiType === "openai-responses";
  return {
    stateless: responses && input.options?.responseStorage === "off",
    webSocket: responses && input.options?.responsesTransport === "websocket",
  };
}

export {
  applyProviderRequestOptionFields,
  applyProviderRequestOptionFieldsWithOutcomes,
  type ProviderRequestOptionFieldOutcome,
} from "./provider-request-option-apply.js";
