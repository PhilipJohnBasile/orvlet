/**
 * Speed, answer length, reasoning summary, image detail, prompt cache retention, response storage
 * and the Responses transport for a provider
 * (specs/cloud-provider-credentials.md, "Request options"). A choice the provider's API does not
 * accept is shown as not sent; a model's own declaration is shown in its editor
 * (specs/model-capability-lifecycle.md).
 */
import { useState } from "react";
import type { TaskServiceTierSelection } from "@orvlet/shared/orvlet-protocol-v4";
import type { ModelRequestControls } from "@orvlet/shared/model-config";
import {
  isLocalNetworkProviderBaseUrl,
  mapProviderRequestOptions,
  modelOffersServiceTier,
  offersUltrafastSpeed,
  type ProviderApiType,
  type ProviderCredentialSourceType,
  type ProviderRequestOptions,
} from "@orvlet/provider";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select.js";
import type { ProviderSettingsFormProvider } from "@/lib/providerSettingsFormTypes.js";
import type { ProviderApiPatch } from "./ProviderAdvancedSection.js";

const UNSET = "unset";

export const REQUEST_OPTION_CHOICES: {
  readonly [K in keyof ProviderRequestOptions]-?: {
    readonly label: string;
    readonly values: ReadonlyArray<{
      readonly value: NonNullable<ProviderRequestOptions[K]>;
      readonly label: string;
    }>;
  };
} = {
  serviceTier: {
    label: "Speed",
    values: [
      { value: "priority", label: "Fast" },
      { value: "default", label: "Standard" },
      { value: "flex", label: "Economy" },
      { value: "ultrafast", label: "Ultrafast" },
    ],
  },
  verbosity: {
    label: "Answer length",
    values: [
      { value: "low", label: "Short" },
      { value: "medium", label: "Medium" },
      { value: "high", label: "Long" },
    ],
  },
  reasoningSummary: {
    label: "Reasoning summary",
    values: [
      { value: "auto", label: "Automatic" },
      { value: "concise", label: "Concise" },
      { value: "detailed", label: "Detailed" },
    ],
  },
  imageDetail: {
    label: "Image detail",
    values: [
      { value: "auto", label: "Automatic" },
      { value: "low", label: "Low" },
      { value: "high", label: "High" },
      { value: "original", label: "Original" },
    ],
  },
  // specs/provider-cache-controls.md, "Retention": OpenAI 24 hours, Anthropic one hour.
  promptCacheRetention: {
    label: "Prompt cache retention",
    values: [
      { value: "standard", label: "Standard" },
      { value: "extended", label: "Extended" },
    ],
  },
  // specs/openai-responses-stateless-reasoning.md: `store: false`; reasoning items are replayed.
  responseStorage: {
    label: "Response storage",
    values: [{ value: "off", label: "Off (stateless)" }],
  },
  // specs/openai-responses-websocket.md: one persistent WebSocket per task, no HTTP fallback.
  responsesTransport: {
    label: "Responses transport",
    values: [{ value: "websocket", label: "WebSocket" }],
  },
};

/** Template id of Orvlet Engine providers (packages/shared/src/orvlet-engine.ts); always local. */
const ORVLET_ENGINE_TEMPLATE_ID = "orvlet-engine";

/**
 * The choices to list for one option. Ultrafast is offered only for a cloud Responses endpoint
 * (never a local server or the Orvlet Engine); a value saved earlier stays listed so it shows.
 */
export function requestOptionChoices(
  option: keyof ProviderRequestOptions,
  provider: {
    readonly apiType: ProviderApiType;
    readonly credentialSourceType?: ProviderCredentialSourceType;
    readonly baseUrl?: string | null;
    readonly templateId?: string;
    readonly current?: string;
  },
): ReadonlyArray<{ readonly value: string; readonly label: string }> {
  const values = REQUEST_OPTION_CHOICES[option].values;
  if (option !== "serviceTier") return values;
  const ultrafast =
    provider.templateId !== ORVLET_ENGINE_TEMPLATE_ID &&
    offersUltrafastSpeed({
      apiType: provider.apiType,
      ...(provider.credentialSourceType
        ? { credentialSourceType: provider.credentialSourceType }
        : {}),
      baseUrl: provider.baseUrl ?? null,
    });
  return values.filter(
    (item) => item.value !== "ultrafast" || ultrafast || provider.current === "ultrafast",
  );
}

/**
 * Tiers for the selected task endpoint and model (specs/model-capability-lifecycle.md "Speeds on
 * this Mac"): every tier is listed, and one the API format, the model's declaration or a provider on
 * this Mac would not send is shown disabled with the reason; the inherited provider option is
 * always safe.
 */
export function supportedTaskServiceTierChoices(provider?: {
  readonly apiType?: ProviderApiType | null;
  readonly credentialSourceType?: ProviderCredentialSourceType;
  readonly baseUrl?: string | null;
  readonly modelControls?: ModelRequestControls | null;
}): ReadonlyArray<{ readonly value: TaskServiceTierSelection; readonly label: string; readonly disabled?: boolean }> {
  const choices: Array<{ value: TaskServiceTierSelection; label: string; disabled?: boolean }> = [
    { value: "inherit", label: "Provider setting" },
  ];
  if (!provider?.apiType) return choices;
  const labels = {
    priority: "Priority",
    default: "Standard",
    flex: "Economy",
  } as const;
  for (const selection of ["priority", "default", "flex"] as const) {
    const mapping = mapProviderRequestOptions({
      apiType: provider.apiType,
      ...(provider.credentialSourceType
        ? { credentialSourceType: provider.credentialSourceType }
        : {}),
      ...(provider.baseUrl === undefined ? {} : { baseUrl: provider.baseUrl }),
      options: { serviceTier: selection },
      ...(provider.modelControls ? { modelControls: provider.modelControls } : {}),
    });
    if (mapping.fields.some((field) => field.option === "serviceTier") && modelOffersServiceTier(selection, provider.modelControls)) {
      choices.push({ value: selection, label: labels[selection] });
      continue;
    }
    const reason = !modelOffersServiceTier(selection, provider.modelControls)
      ? "not offered by this model"
      : isLocalNetworkProviderBaseUrl(provider.baseUrl)
        ? "not a speed of a model on this Mac"
        : "not on this provider's API";
    choices.push({ value: selection, label: `${labels[selection]} (${reason})`, disabled: true });
  }
  return choices;
}

/** The options after changing one; null when none is left. */
export function withRequestOption(
  current: ProviderRequestOptions | null | undefined,
  option: keyof ProviderRequestOptions,
  value: string,
): ProviderRequestOptions | null {
  const next: Record<string, string> = { ...current };
  if (value === UNSET) delete next[option];
  else next[option] = value;
  return Object.keys(next).length > 0 ? (next as ProviderRequestOptions) : null;
}

export function ProviderRequestOptionsField({
  provider,
  readOnly,
  onSave,
}: {
  provider: ProviderSettingsFormProvider;
  readOnly?: boolean;
  onSave: (patch: ProviderApiPatch) => Promise<void>;
}) {
  const current = provider.config.api?.requestOptions ?? null;
  const apiType = provider.config.api?.type ?? "anthropic-messages";
  const sourceType = provider.config.access?.credentialSource?.type;
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  const baseUrl = provider.config.api?.baseUrl ?? null;
  const mapping = mapProviderRequestOptions({
    apiType,
    ...(sourceType ? { credentialSourceType: sourceType } : {}),
    options: current,
    baseUrl,
  });

  const change = async (option: keyof ProviderRequestOptions, value: string) => {
    setSaving(true);
    setError(null);
    try {
      await onSave({ requestOptions: withRequestOption(current, option, value) });
    } catch (cause) {
      setError(cause instanceof Error ? cause.message : "The request options were not saved.");
    } finally {
      setSaving(false);
    }
  };

  return (
    <div data-testid="model-provider-request-options">
      <div className="mb-1 block text-ui-base text-foreground-subtle">Request options</div>
      <div className="flex flex-wrap gap-3">
        {(Object.keys(REQUEST_OPTION_CHOICES) as Array<keyof ProviderRequestOptions>).map(
          (option) => {
            const config = REQUEST_OPTION_CHOICES[option];
            const id = `provider-request-option-${option}-${provider.providerId}`;
            return (
              <div key={option} className="min-w-40">
                <label htmlFor={id} className="mb-1 block text-ui-caption text-foreground-subtle">
                  {config.label}
                </label>
                <Select
                  value={current?.[option] ?? UNSET}
                  disabled={readOnly || saving}
                  onValueChange={(value) => void change(option, value)}
                >
                  <SelectTrigger id={id} size="lg" className="w-full justify-between">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent align="start">
                    <SelectItem value={UNSET}>Not set</SelectItem>
                    {requestOptionChoices(option, {
                      apiType,
                      ...(sourceType ? { credentialSourceType: sourceType } : {}),
                      baseUrl,
                      ...(provider.templateId ? { templateId: provider.templateId } : {}),
                      ...(current?.[option] ? { current: current[option] } : {}),
                    }).map((item) => (
                      <SelectItem key={item.value} value={item.value}>
                        {item.label}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </div>
            );
          },
        )}
      </div>
      <p className="mt-1 text-ui-caption text-foreground-subtle">
        Sent only when chosen and only where this provider&apos;s API and the model accept it. A
        faster speed or a higher image detail may cost more. Each model&apos;s editor shows what it
        is sent.
      </p>
      {mapping.ignored.map((item) => (
        <p
          key={item.option}
          className="mt-1 text-ui-caption text-foreground-subtle"
          data-testid="model-provider-request-option-ignored"
        >
          {item.message}
        </p>
      ))}
      {error ? <p className="mt-1 text-ui-caption text-destructive">{error}</p> : null}
    </div>
  );
}
