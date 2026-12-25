/* oxlint-disable eslint(max-lines) -- Provider and Access Config of Overlay/The sequencing must concentrate on the maintenance of the same common type; the documents shall be dispersed by the configuration after the contract is stable. */
import { ConfigOverlay, type ConfigValidationIssue } from "../config-overlay.js";
import type { z } from "zod";
import {
  completeApiKeyAccessDataSchema,
  completeProviderApiDataSchema,
  completeProviderConfigDataSchema,
  type providerApiTypeDataSchema,
  type providerGroupDataSchema,
  type providerVisibilityDataSchema,
  type providerLogoDataSchema,
  type apiKeyAccessDataSchema,
  type providerAccessDataSchema,
  type providerApiDataSchema,
  type providerConfigDataSchema,
  type providerTemplateNameMapDataSchema,
  type providerTemplateDataSchema,
} from "./provider-data-schema.js";
import { validateConfigSchema } from "./schema-validation.js";
export {
  AWS_PROFILE_NAME_PATTERN,
  AWS_REGION_PATTERN,
  credentialSourceIssue,
  PROVIDER_KEY_HELPER_DEFAULT_TIMEOUT_MS,
  PROVIDER_KEY_HELPER_DEFAULT_TTL_SECONDS,
  PROVIDER_KEY_HELPER_MAX_ARGS,
  PROVIDER_KEY_HELPER_MAX_TIMEOUT_MS,
  PROVIDER_KEY_HELPER_MAX_TTL_SECONDS,
  PROVIDER_KEY_HELPER_MIN_TIMEOUT_MS,
  PROVIDER_REASONING_SUMMARY_LEVELS,
  PROVIDER_SERVICE_TIERS,
  PROVIDER_VERBOSITY_LEVELS,
  type ProviderCredentialSource,
  type ProviderCredentialSourceType,
  type ProviderRequestOptions,
  PROVIDER_KEY_POOL_MAX_KEYS,
  PROVIDER_KEY_POOL_STRATEGIES,
  PROVIDER_POOL_KEY_ID_PATTERN,
  type ProviderKeyPoolStrategy,
  PROVIDER_ACCOUNT_ID_PATTERN,
  PROVIDER_ACCOUNT_MAX,
  PROVIDER_ACCOUNTS_CONFLICT_MESSAGE,
} from "./provider-data-schema.js";
import type { ModelId, ProviderId, ProviderTemplateId } from "./ids.js";
import type { ProviderConfigRuleData } from "./rule-data-schema.js";

export type ProviderApiType = z.infer<typeof providerApiTypeDataSchema>;
export type ProviderGroup = z.infer<typeof providerGroupDataSchema>;

export type ApiKeyAccessConfigInput = Omit<ApiKeyAccessConfigObject, "type"> & {
  readonly type?: ApiKeyAccessConfigObject["type"];
};

export type ApiKeyAccessConfigObject = Readonly<z.infer<typeof apiKeyAccessDataSchema>>;

export class ApiKeyAccessConfig extends ConfigOverlay<ApiKeyAccessConfig> {
  readonly type: ApiKeyAccessConfigObject["type"];
  readonly apiKey?: ApiKeyAccessConfigInput["apiKey"];
  readonly credentialRef?: ApiKeyAccessConfigInput["credentialRef"];
  readonly hasApiKey?: ApiKeyAccessConfigInput["hasApiKey"];
  readonly apiKeyManagementUrl?: ApiKeyAccessConfigInput["apiKeyManagementUrl"];
  readonly apiKeyRequired?: ApiKeyAccessConfigInput["apiKeyRequired"];
  readonly apiKeyHint?: ApiKeyAccessConfigInput["apiKeyHint"];
  readonly keyPool?: ApiKeyAccessConfigInput["keyPool"];
  readonly credentialSource?: ApiKeyAccessConfigInput["credentialSource"];
  readonly accounts?: ApiKeyAccessConfigInput["accounts"];
  readonly endpointPool?: ApiKeyAccessConfigInput["endpointPool"];

  constructor(input: ApiKeyAccessConfigInput = {}) {
    super();
    this.type = input.type ?? "api-key";
    this.apiKey = input.apiKey;
    this.credentialRef = input.credentialRef;
    this.hasApiKey = input.hasApiKey;
    this.apiKeyManagementUrl = input.apiKeyManagementUrl;
    this.apiKeyRequired = input.apiKeyRequired;
    this.apiKeyHint = input.apiKeyHint;
    this.keyPool = input.keyPool
      ? Object.freeze({
          ...input.keyPool,
          keys: Object.freeze(input.keyPool.keys.map((key) => Object.freeze({ ...key }))),
        })
      : input.keyPool;
    this.credentialSource = freezeCredentialSource(input.credentialSource);
    this.accounts = input.accounts
      ? Object.freeze({
          ...input.accounts,
          entries: Object.freeze(
            input.accounts.entries.map((entry) =>
              Object.freeze({
                ...entry,
                ...(entry.headerNames ? { headerNames: Object.freeze([...entry.headerNames]) } : {}),
              }),
            ),
          ),
        })
      : input.accounts;
    this.endpointPool = input.endpointPool
      ? Object.freeze({
          providerIds: Object.freeze([...input.endpointPool.providerIds]),
          ...(input.endpointPool.canary ? { canary: Object.freeze({ ...input.endpointPool.canary }) } : {}),
        })
      : input.endpointPool;
    Object.freeze(this);
  }

  overlay(next: ApiKeyAccessConfig): ApiKeyAccessConfig {
    return new ApiKeyAccessConfig({
      type: next.type,
      apiKey: this.overlayValue(this.apiKey, next.apiKey),
      credentialRef: this.overlayValue(this.credentialRef, next.credentialRef),
      hasApiKey: this.overlayValue(this.hasApiKey, next.hasApiKey),
      apiKeyManagementUrl: this.overlayValue(this.apiKeyManagementUrl, next.apiKeyManagementUrl),
      apiKeyRequired: this.overlayValue(this.apiKeyRequired, next.apiKeyRequired),
      apiKeyHint: this.overlayValue(this.apiKeyHint, next.apiKeyHint),
      // A pool is replaced as a whole; its key list is one value (specs/credential-pools.md).
      keyPool: this.overlayValue(this.keyPool, next.keyPool),
      // A credential source is replaced as a whole (specs/cloud-provider-credentials.md).
      credentialSource: this.overlayValue(this.credentialSource, next.credentialSource),
      // Accounts are replaced as a whole (specs/provider-account-switcher.md).
      accounts: this.overlayValue(this.accounts, next.accounts),
      // Pool membership is replaced as a whole (specs/ollama-endpoint-pools.md).
      endpointPool: this.overlayValue(this.endpointPool, next.endpointPool),
    });
  }

  validateComplete(path: readonly string[] = []): readonly ConfigValidationIssue[] {
    return validateConfigSchema(completeApiKeyAccessDataSchema, this.toJSON(), path);
  }

  toJSON(): ApiKeyAccessConfigObject {
    return {
      type: this.type,
      ...objectWithoutUndefined({
        apiKey: this.apiKey,
        credentialRef: this.credentialRef,
        hasApiKey: this.hasApiKey,
        apiKeyManagementUrl: this.apiKeyManagementUrl,
        apiKeyRequired: this.apiKeyRequired,
        apiKeyHint: this.apiKeyHint,
        keyPool: this.keyPool,
        credentialSource: this.credentialSource,
        accounts: this.accounts,
        endpointPool: this.endpointPool,
      }),
    };
  }
}

function freezeCredentialSource(
  source: ApiKeyAccessConfigInput["credentialSource"],
): ApiKeyAccessConfigInput["credentialSource"] {
  if (!source) return source;
  return source.type === "command"
    ? Object.freeze({ ...source, command: Object.freeze([...source.command]) })
    : Object.freeze({ ...source });
}

export type ProviderAccessConfig = ApiKeyAccessConfig;

export type ProviderAccessConfigObject = Readonly<z.infer<typeof providerAccessDataSchema>>;

/** handmade Key The Editor/Save the ability to share judgment, not put the package Key Wrong to normal API Key. */
export function isApiKeyAccess<T extends { readonly type: string }>(
  access: T | null | undefined,
): access is Extract<T, { readonly type: ApiKeyAccessConfigObject["type"] }> {
  return access?.type === "api-key";
}

export type ProviderVisibility = z.infer<typeof providerVisibilityDataSchema>;

export type ProviderLogoRef = Readonly<z.infer<typeof providerLogoDataSchema>>;

export type ProviderApiConfigInput = Readonly<z.infer<typeof providerApiDataSchema>>;

export class ProviderApiConfig extends ConfigOverlay<ProviderApiConfig> {
  readonly type?: ProviderApiConfigInput["type"];
  readonly baseUrl?: ProviderApiConfigInput["baseUrl"];
  readonly headers?: ProviderApiConfigInput["headers"];
  readonly headerNames?: ProviderApiConfigInput["headerNames"];
  readonly responseTimeoutMs?: ProviderApiConfigInput["responseTimeoutMs"];
  readonly maxParallelRequests?: ProviderApiConfigInput["maxParallelRequests"];
  readonly promptCacheKey?: ProviderApiConfigInput["promptCacheKey"];
  readonly privacyFilter?: ProviderApiConfigInput["privacyFilter"];
  readonly clientCertFile?: ProviderApiConfigInput["clientCertFile"];
  readonly clientKeyFile?: ProviderApiConfigInput["clientKeyFile"];
  readonly requestOptions?: ProviderApiConfigInput["requestOptions"];
  readonly hostedTools?: ProviderApiConfigInput["hostedTools"];
  readonly standaloneWebSearch?: ProviderApiConfigInput["standaloneWebSearch"];

  constructor(input: ProviderApiConfigInput = {}) {
    super();
    this.type = input.type;
    this.baseUrl = input.baseUrl;
    this.headers = input.headers ? Object.freeze({ ...input.headers }) : input.headers;
    this.headerNames = input.headerNames
      ? Object.freeze([...input.headerNames])
      : input.headerNames;
    this.responseTimeoutMs = input.responseTimeoutMs;
    this.maxParallelRequests = input.maxParallelRequests;
    this.promptCacheKey = input.promptCacheKey;
    this.privacyFilter = input.privacyFilter;
    this.clientCertFile = input.clientCertFile;
    this.clientKeyFile = input.clientKeyFile;
    this.requestOptions = input.requestOptions
      ? Object.freeze({ ...input.requestOptions })
      : input.requestOptions;
    this.hostedTools = input.hostedTools ? Object.freeze({ ...input.hostedTools }) : input.hostedTools;
    this.standaloneWebSearch = input.standaloneWebSearch
      ? Object.freeze({ ...input.standaloneWebSearch })
      : input.standaloneWebSearch;
    Object.freeze(this);
  }

  overlay(next: ProviderApiConfig): ProviderApiConfig {
    return new ProviderApiConfig({
      type: this.overlayValue(this.type, next.type),
      baseUrl: this.overlayValue(this.baseUrl, next.baseUrl),
      headers: this.overlayValue(this.headers, next.headers),
      headerNames: this.overlayValue(this.headerNames, next.headerNames),
      responseTimeoutMs: this.overlayValue(this.responseTimeoutMs, next.responseTimeoutMs),
      maxParallelRequests: this.overlayValue(this.maxParallelRequests, next.maxParallelRequests),
      promptCacheKey: this.overlayValue(this.promptCacheKey, next.promptCacheKey),
      privacyFilter: this.overlayValue(this.privacyFilter, next.privacyFilter),
      clientCertFile: this.overlayValue(this.clientCertFile, next.clientCertFile),
      clientKeyFile: this.overlayValue(this.clientKeyFile, next.clientKeyFile),
      requestOptions: this.overlayValue(this.requestOptions, next.requestOptions),
      hostedTools: this.overlayValue(this.hostedTools, next.hostedTools),
      standaloneWebSearch: this.overlayValue(this.standaloneWebSearch, next.standaloneWebSearch),
    });
  }

  validateComplete(path: readonly string[] = []): readonly ConfigValidationIssue[] {
    // The Old Tests Only Judge type It’s not empty. It’s untrustworthy JS Value can be circumvented; access and storage shared schema.
    return validateConfigSchema(completeProviderApiDataSchema, this.toJSON(), path);
  }

  toJSON(): ProviderApiConfigInput {
    return objectWithoutUndefined({
      type: this.type,
      baseUrl: this.baseUrl,
      headers: this.headers,
      headerNames: this.headerNames,
      responseTimeoutMs: this.responseTimeoutMs,
      maxParallelRequests: this.maxParallelRequests,
      promptCacheKey: this.promptCacheKey,
      privacyFilter: this.privacyFilter,
      clientCertFile: this.clientCertFile,
      clientKeyFile: this.clientKeyFile,
      requestOptions: this.requestOptions,
      hostedTools: this.hostedTools,
      standaloneWebSearch: this.standaloneWebSearch,
    });
  }
}

export type ProviderConfigInput = Omit<ProviderConfigObject, "access" | "api"> & {
  readonly access?: ProviderAccessConfig | null;
  readonly api?: ProviderApiConfig | null;
};

export type ProviderConfigObject = Readonly<z.infer<typeof providerConfigDataSchema>>;

export class ProviderConfig extends ConfigOverlay<ProviderConfig> {
  readonly group?: ProviderConfigObject["group"];
  readonly logo?: ProviderConfigObject["logo"];
  readonly access?: ProviderAccessConfig | null;
  readonly api?: ProviderApiConfig | null;
  readonly builtinModelIds?: ProviderConfigObject["builtinModelIds"];
  readonly personalModelIds?: ProviderConfigObject["personalModelIds"];
  readonly modelOrder?: ProviderConfigObject["modelOrder"];
  readonly visibility?: ProviderConfigObject["visibility"];

  constructor(input: ProviderConfigInput = {}) {
    super();
    this.group = input.group;
    this.logo = freezeProviderLogo(input.logo);
    this.access = input.access;
    this.api = input.api;
    this.builtinModelIds = freezeModelIds(input.builtinModelIds);
    this.personalModelIds = freezeModelIds(input.personalModelIds);
    this.modelOrder = freezeModelIds(input.modelOrder);
    this.visibility = input.visibility;
    Object.freeze(this);
  }

  overlay(next: ProviderConfig): ProviderConfig {
    return new ProviderConfig({
      group: this.overlayValue(this.group, next.group),
      logo: this.overlayValue(this.logo, next.logo),
      access: overlayProviderAccess(this.access, next.access),
      api: this.overlayConfig(this.api, next.api),
      builtinModelIds: this.overlayValue(this.builtinModelIds, next.builtinModelIds),
      personalModelIds: this.overlayValue(this.personalModelIds, next.personalModelIds),
      modelOrder: this.overlayValue(this.modelOrder, next.modelOrder),
      visibility: this.overlayValue(this.visibility, next.visibility),
    });
  }

  withBuiltinModelIds(builtinModelIds: readonly ModelId[]): ProviderConfig {
    return this.overlay(new ProviderConfig({ builtinModelIds }));
  }

  withPersonalModelIds(modelIds: readonly ModelId[]): ProviderConfig {
    return this.overlay(new ProviderConfig({ personalModelIds: modelIds }));
  }

  withModelOrder(modelOrder: readonly ModelId[]): ProviderConfig {
    return this.overlay(new ProviderConfig({ modelOrder }));
  }

  withoutGroup(): ProviderConfig {
    return new ProviderConfig({
      logo: this.logo,
      access: this.access,
      api: this.api,
      builtinModelIds: this.builtinModelIds,
      personalModelIds: this.personalModelIds,
      modelOrder: this.modelOrder,
      visibility: this.visibility,
    });
  }

  /** Normal Provider Fields saved do not have membership changes; membership can only be updated by operating in a clear field. */
  withModelMembershipFrom(source: ProviderConfig | undefined): ProviderConfig {
    return new ProviderConfig({
      group: this.group,
      logo: this.logo,
      access: this.access,
      api: this.api,
      builtinModelIds: source?.builtinModelIds,
      personalModelIds: source?.personalModelIds,
      modelOrder: source?.modelOrder,
      visibility: this.visibility,
    });
  }

  validateComplete(path: readonly string[] = []): readonly ConfigValidationIssue[] {
    // No longer validate the fields by replacing the value fields, nor display the fields/Optional fields such as members are converted into executing mandatory items.
    return validateConfigSchema(completeProviderConfigDataSchema, this.toJSON(), path);
  }

  toJSON(): ProviderConfigObject {
    return objectWithoutUndefined({
      group: this.group,
      logo: this.logo,
      access: this.access?.toJSON() ?? this.access,
      api: this.api?.toJSON() ?? this.api,
      builtinModelIds: this.builtinModelIds,
      personalModelIds: this.personalModelIds,
      modelOrder: this.modelOrder,
      visibility: this.visibility,
    });
  }
}

/** Public configuration projections never expose legacy or unsaved secret values. */
export function serializePublicProviderConfig(config: ProviderConfig): ProviderConfigObject {
  const value = config.toJSON();
  let access = value.access;
  let api = value.api;
  if (access) {
    const { apiKey, keyPool, ...publicAccess } = access;
    access = {
      ...publicAccess,
      hasApiKey: access.hasApiKey ?? Boolean(apiKey),
      ...(keyPool === undefined ? {} : { keyPool: publicProviderKeyPool(keyPool) }),
    };
  }
  if (api) {
    const { headers, ...publicApi } = api;
    api = { ...publicApi, headerNames: api.headerNames ?? Object.keys(headers ?? {}) };
  }
  return { ...value, access, api };
}

/** Pool metadata without transient key values (specs/credential-pools.md). */
export function publicProviderKeyPool(
  keyPool: ApiKeyAccessConfigObject["keyPool"],
): ApiKeyAccessConfigObject["keyPool"] {
  if (!keyPool) return keyPool;
  return {
    strategy: keyPool.strategy,
    ...(keyPool.primaryHint == null ? {} : { primaryHint: keyPool.primaryHint }),
    keys: keyPool.keys.flatMap((key) =>
      key.id ? [{ id: key.id, ...(key.hint == null ? {} : { hint: key.hint }) }] : [],
    ),
  };
}

export type ProviderTemplateNameMap = Readonly<z.infer<typeof providerTemplateNameMapDataSchema>>;
export type ProviderTemplateLocale = keyof ProviderTemplateNameMap;

export type ProviderTemplateInput = Omit<ProviderTemplateObject, "config"> & {
  readonly config: ProviderConfig;
};

export type ProviderTemplateObject = Readonly<z.infer<typeof providerTemplateDataSchema>>;

/** Template The data and Provider Overlay The area, not in itself Provider. */
export class ProviderTemplate {
  readonly templateId: ProviderTemplateId;
  readonly templateNameMap: ProviderTemplateNameMap;
  readonly config: ProviderConfig;

  constructor(input: ProviderTemplateInput) {
    this.templateId = input.templateId;
    this.templateNameMap = Object.freeze({ ...input.templateNameMap });
    this.config = input.config;
    Object.freeze(this);
  }

  toJSON(): ProviderTemplateObject {
    return {
      templateId: this.templateId,
      templateNameMap: this.templateNameMap,
      config: this.config.toJSON(),
    };
  }
}

export function resolveProviderTemplateName(
  templateId: ProviderTemplateId,
  template: Pick<ProviderTemplate, "templateNameMap">,
  locale: ProviderTemplateLocale,
): string {
  return (
    template.templateNameMap[locale]?.trim() ||
    template.templateNameMap["en-US"]?.trim() ||
    templateId
  );
}

/** Built-in Template and the real Provider Use different identity spaces; Template Never to enter Registry. */
export class ProviderTemplateMap extends ConfigOverlay<ProviderTemplateMap> {
  readonly #values: ReadonlyMap<ProviderTemplateId, ProviderTemplate>;

  constructor(entries: Iterable<readonly [ProviderTemplateId, ProviderTemplate]> = []) {
    super();
    const values = new Map<ProviderTemplateId, ProviderTemplate>();
    for (const [templateId, template] of entries) {
      if (values.has(templateId)) throw new Error(`duplicate Provider Template key: ${templateId}`);
      values.set(templateId, template);
    }
    this.#values = values;
    Object.freeze(this);
  }

  static empty(): ProviderTemplateMap {
    return new ProviderTemplateMap();
  }

  overlay(next: ProviderTemplateMap): ProviderTemplateMap {
    const result = new Map(this.#values);
    for (const [templateId, template] of next.#values) result.set(templateId, template);
    return new ProviderTemplateMap(result);
  }

  validateComplete(): readonly ConfigValidationIssue[] {
    return [];
  }

  get(templateId: ProviderTemplateId): ProviderTemplate | undefined {
    return this.#values.get(templateId);
  }

  has(templateId: ProviderTemplateId): boolean {
    return this.#values.has(templateId);
  }

  keys(): ProviderTemplateId[] {
    return [...this.#values.keys()];
  }

  entries(): Array<readonly [ProviderTemplateId, ProviderTemplate]> {
    return [...this.#values.entries()];
  }

  toJSON(): ProviderTemplateObject[] {
    return this.entries().map(([, template]) => template.toJSON());
  }
}

function freezeProviderLogo(
  logo: ProviderLogoRef | null | undefined,
): ProviderLogoRef | null | undefined {
  return logo ? Object.freeze({ ...logo }) : logo;
}

function freezeModelIds(
  modelIds: readonly ModelId[] | null | undefined,
): readonly ModelId[] | null | undefined {
  if (!modelIds) return modelIds;
  return Object.freeze(
    modelIds.map((modelId) => {
      const normalized = modelId.trim();
      if (!normalized) throw new Error("Model ID must not be empty");
      return normalized;
    }),
  );
}

export type ProviderConfigRule = Readonly<
  Omit<ProviderConfigRuleData, "config"> & { config: ProviderConfig }
>;

/** The index only saves the full rules; get/entries It is a content projection, and when changing members cannot lose the external identity and name. */
export class ProviderConfigMap extends ConfigOverlay<ProviderConfigMap> {
  readonly #values: ReadonlyMap<ProviderId, ProviderConfigRule>;

  constructor(entries: Iterable<ProviderConfigRule | readonly [ProviderId, ProviderConfig]> = []) {
    super();
    const values = new Map<ProviderId, ProviderConfigRule>();
    for (const entry of entries) {
      const rule = "providerId" in entry ? entry : { providerId: entry[0], config: entry[1] };
      if (values.has(rule.providerId))
        throw new Error(`duplicate Provider key: ${rule.providerId}`);
      values.set(rule.providerId, Object.freeze({ ...rule }));
    }
    this.#values = values;
    Object.freeze(this);
  }

  static empty(): ProviderConfigMap {
    return new ProviderConfigMap();
  }

  overlay(next: ProviderConfigMap): ProviderConfigMap {
    const result = new Map(this.#values);
    for (const [providerId, rule] of next.#values) {
      const current = result.get(providerId);
      result.set(
        providerId,
        current
          ? {
              providerId,
              templateId: this.overlayValue(current.templateId, rule.templateId),
              providerName: this.overlayValue(current.providerName, rule.providerName),
              enabled: this.overlayValue(current.enabled, rule.enabled),
              config: current.config.overlay(rule.config),
            }
          : rule,
      );
    }
    return new ProviderConfigMap(result.values());
  }

  mapConfigs(
    transform: (
      config: ProviderConfig,
      providerId: ProviderId,
      rule: ProviderConfigRule,
    ) => ProviderConfig,
  ): ProviderConfigMap {
    return new ProviderConfigMap(
      this.rules().map((rule) => ({
        ...rule,
        config: transform(rule.config, rule.providerId, rule),
      })),
    );
  }

  reorder(providerIds: readonly ProviderId[]): ProviderConfigMap {
    const result = new Map<ProviderId, ProviderConfigRule>();
    for (const providerId of providerIds) {
      const rule = this.#values.get(providerId);
      if (rule && !result.has(providerId)) result.set(providerId, rule);
    }
    for (const [providerId, rule] of this.#values) {
      if (!result.has(providerId)) result.set(providerId, rule);
    }
    return new ProviderConfigMap(result.values());
  }

  set(providerId: ProviderId, config: ProviderConfig): ProviderConfigMap {
    return this.setRule({ ...this.#values.get(providerId), providerId, config });
  }

  setRule(rule: ProviderConfigRule): ProviderConfigMap {
    const result = new Map(this.#values);
    result.set(rule.providerId, rule);
    return new ProviderConfigMap(result.values());
  }

  delete(providerId: ProviderId): ProviderConfigMap {
    return new ProviderConfigMap(this.rules().filter((rule) => rule.providerId !== providerId));
  }

  validateComplete(path: readonly string[] = []): readonly ConfigValidationIssue[] {
    return this.entries().flatMap(([providerId, config]) =>
      config.validateComplete([...path, providerId]),
    );
  }

  get(providerId: ProviderId): ProviderConfig | undefined {
    return this.#values.get(providerId)?.config;
  }
  getRule(providerId: ProviderId): ProviderConfigRule | undefined {
    return this.#values.get(providerId);
  }
  has(providerId: ProviderId): boolean {
    return this.#values.has(providerId);
  }
  keys(): ProviderId[] {
    return [...this.#values.keys()];
  }
  rules(): ProviderConfigRule[] {
    return [...this.#values.values()];
  }
  entries(): Array<readonly [ProviderId, ProviderConfig]> {
    return this.rules().map((rule) => [rule.providerId, rule.config]);
  }

  toJSON(): ProviderConfigRuleData[] {
    return this.rules().map(({ config, ...rule }) =>
      objectWithoutUndefined({ ...rule, config: config.toJSON() }),
    );
  }
}

function overlayProviderAccess(
  current: ProviderAccessConfig | null | undefined,
  next: ProviderAccessConfig | null | undefined,
): ProviderAccessConfig | null | undefined {
  if (next === undefined) return current;
  if (next === null || current === undefined || current === null) return next;
  if (current.type !== next.type) return next;
  switch (current.type) {
    case "api-key":
      return current.overlay(next as ApiKeyAccessConfig);
  }
}

function objectWithoutUndefined<T extends object>(input: T): T {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined)) as T;
}
