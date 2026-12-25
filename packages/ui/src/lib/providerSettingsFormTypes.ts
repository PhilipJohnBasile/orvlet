import { isApiKeyAccess } from "@orvlet/provider";
import type {
  ConfigValidationIssue,
  ModelConfigObject,
  ProviderConfigObject,
  ProviderSettingsProviderView,
} from "@orvlet/provider";
import { formatProviderDisplayName } from "@orvlet/shared";

/** Provider state used by the settings page during one editing session. */
export interface ProviderSettingsFormProvider extends Pick<
  ProviderSettingsProviderView,
  "providerName" | "templateId"
> {
  providerId: string;
  /** Only this mode is explicitly changed; other editors must not persist the inherited name into a personal configuration. */
  providerNameUpdate?: string | null;
  /** Only the outer-layer patch of this manifest is toggled; ordinary field editing does not copy the inherited start/stop value. */
  enabledUpdate?: boolean;
  enabled: boolean;
  /** Registry state received from the current Official, Personal, and Account facts. */
  executable: boolean;
  issues?: readonly ConfigValidationIssue[];
  hasPersonalConfig: boolean;
  /** The renderer only modifies and submits this shortcut's Personal overlay. */
  personalConfig: ProviderConfigObject;
  /** Read-only inherited baseline and instant statement display values; not persisted directly. */
  config: ProviderConfigObject;
  models: ProviderSettingsFormModel[];
}

/** Model state used by the settings page during one editing session. */
export interface ProviderSettingsFormModel {
  kind: "candidate";
  modelId: string;
  builtin: boolean;
  /** Personal Rule takes precedence over Built-in Rule Analysis results; used for editor expression inheritance and scatter coverage. */
  inheritedConfig?: ModelConfigObject;
  personalConfig: ModelConfigObject;
  /** Missing/undefined or true means to follow the Built-in recommended configuration; false represents a fixed personal configuration. */
  useRecommendedConfig?: boolean;
  config: ModelConfigObject;
  hasPersonalConfig: boolean;
  executable: boolean;
  selectable: boolean;
  issues?: readonly ConfigValidationIssue[];
}

export function getProviderFormLabel(
  provider: Pick<ProviderSettingsFormProvider, "providerId" | "providerName">,
): string {
  return formatProviderDisplayName(provider.providerName?.trim() || provider.providerId);
}

export function getProviderFormApiKey(
  _provider: Pick<ProviderSettingsFormProvider, "config">,
): string {
  // Saved credentials are never returned to a form; this field holds a replacement draft only.
  return "";
}

export function getProviderFormHasApiKey(
  provider: Pick<ProviderSettingsFormProvider, "config">,
): boolean {
  return isApiKeyAccess(provider.config.access) && Boolean(provider.config.access.hasApiKey);
}

/** Whether the provider's template says its endpoint always needs a key, even on this Mac. */
export function getProviderFormApiKeyRequired(
  provider: Pick<ProviderSettingsFormProvider, "config">,
): boolean {
  return isApiKeyAccess(provider.config.access) && provider.config.access.apiKeyRequired === true;
}

/** The template's note on where to find the key, when it has one. */
export function getProviderFormApiKeyHint(
  provider: Pick<ProviderSettingsFormProvider, "config">,
): string | undefined {
  return isApiKeyAccess(provider.config.access)
    ? provider.config.access.apiKeyHint?.trim() || undefined
    : undefined;
}

export function getProviderFormApiKeyManagementUrl(
  provider: Pick<ProviderSettingsFormProvider, "config">,
): string | undefined {
  return isApiKeyAccess(provider.config.access)
    ? (provider.config.access.apiKeyManagementUrl ?? undefined)
    : undefined;
}
