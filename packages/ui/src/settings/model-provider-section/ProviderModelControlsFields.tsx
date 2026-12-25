/**
 * Request controls and availability of a model on its provider (specs/model-capability-lifecycle.md):
 * what the model accepts there, the user's availability records per surface, and what requests to
 * this model are actually sent ("On this provider"), computed with the same mapping as requests.
 */
import {
  describeModelRequestControls,
  promptCacheRetentionVendor,
  type ModelRequestControlLine,
  type ProviderApiType,
  type ProviderCredentialSourceType,
  type ProviderRequestOptions,
} from "@orvlet/provider";
import {
  IMAGE_DETAIL_LEVELS,
  MODEL_NATIVE_TOOLS,
  REQUEST_SERVICE_TIERS,
  type ModelRequestControls,
} from "@orvlet/shared/model-config";
import {
  BooleanModelOption,
  ChoiceModelOptions,
} from "@/settings/model-provider-section/ProviderModelMetadataFields.js";
import { ProviderModelAvailabilityFields } from "@/settings/model-provider-section/ProviderModelAvailabilityFields.js";
import type { ProviderModelDraftValues } from "@/settings/model-provider-section/ProviderModelMetadata.js";

/** The provider facts the model editor needs to show what requests to this model are sent. */
export interface ProviderModelRequestContext {
  /** The provider, for the on-demand check of its model list. */
  readonly providerId?: string;
  readonly apiType: ProviderApiType;
  readonly credentialSourceType?: ProviderCredentialSourceType;
  readonly baseUrl?: string | null;
  readonly requestOptions?: ProviderRequestOptions | null;
}

const TIER_LABELS: Record<(typeof REQUEST_SERVICE_TIERS)[number], string> = {
  priority: "Fast",
  default: "Standard",
  flex: "Economy",
  ultrafast: "Ultrafast",
};
const DETAIL_LABELS: Record<(typeof IMAGE_DETAIL_LEVELS)[number], string> = {
  auto: "Automatic",
  low: "Low",
  high: "High",
  original: "Original",
};

const NATIVE_TOOL_LABELS: Record<(typeof MODEL_NATIVE_TOOLS)[number], string> = {
  apply_patch: "apply_patch (ApplyPatch)",
  shell: "shell (Bash)",
};

type Tristate = "unset" | "accepted" | "refused";
const TRISTATE_OPTIONS: readonly { value: Tristate; label: string }[] = [
  { value: "unset", label: "Not declared" },
  { value: "accepted", label: "Accepted" },
  { value: "refused", label: "Not accepted" },
];
type Declared = "unset" | "declared";
const DECLARED_OPTIONS: readonly { value: Declared; label: string }[] = [
  { value: "unset", label: "Not declared" },
  { value: "declared", label: "Only these" },
];

function tristate(value: boolean | undefined): Tristate {
  return value === undefined ? "unset" : value ? "accepted" : "refused";
}

function fromTristate(value: Tristate): boolean | undefined {
  return value === "unset" ? undefined : value === "accepted";
}

const CACHE_TTL_OPTIONS = (vendor: "openai" | "anthropic" | undefined): readonly { value: string; label: string }[] => [
  { value: "unset", label: "Provider default" },
  { value: "standard", label: vendor === "anthropic" ? "5 minutes" : "In memory" },
  { value: "extended", label: vendor === "anthropic" ? "1 hour" : "24 hours" },
];

/** The declaration after changing one field; an empty declaration is none. */
export function withRequestControl<K extends keyof ModelRequestControls>(
  current: ModelRequestControls | null | undefined,
  key: K,
  value: ModelRequestControls[K] | undefined,
): ModelRequestControls | null {
  const next: Record<string, unknown> = { ...current };
  if (value === undefined) delete next[key];
  else next[key] = value;
  return Object.keys(next).length > 0 ? (next as ModelRequestControls) : null;
}

function toggled<T extends string>(list: readonly T[] | undefined, value: T, order: readonly T[]): T[] {
  const set = new Set(list ?? []);
  if (set.has(value)) set.delete(value);
  else set.add(value);
  return order.filter((item) => set.has(item));
}

/** "On this provider" lines for the edited declaration (also used by tests). */
export function modelRequestControlLines(input: {
  readonly context?: ProviderModelRequestContext;
  readonly controls?: ModelRequestControls | null;
  readonly modelId: string;
  readonly reasoningLevels: readonly string[];
}): readonly ModelRequestControlLine[] {
  if (!input.context) return [];
  return describeModelRequestControls({
    apiType: input.context.apiType,
    ...(input.context.credentialSourceType ? { credentialSourceType: input.context.credentialSourceType } : {}),
    baseUrl: input.context.baseUrl ?? null,
    options: input.context.requestOptions ?? null,
    ...(input.controls ? { modelControls: input.controls } : {}),
    ...(input.modelId.trim() ? { modelId: input.modelId.trim() } : {}),
    reasoningLevels: input.reasoningLevels,
  });
}

export { modelAvailabilityLines } from "@/settings/model-provider-section/ProviderModelAvailabilityFields.js";

export function ProviderModelControlsFields({
  draft,
  context,
  onDraftChange,
}: {
  draft: Pick<
    ProviderModelDraftValues,
    "idValue" | "reasoningLevelValuesValue" | "requestControlsValue" | "lifecycleValue"
  >;
  context?: ProviderModelRequestContext;
  onDraftChange: (
    patch: Partial<Pick<ProviderModelDraftValues, "requestControlsValue" | "lifecycleValue">>,
  ) => void;
}) {
  const controls = draft.requestControlsValue ?? null;
  const records = draft.lifecycleValue ?? [];
  const setControl = <K extends keyof ModelRequestControls>(key: K, value: ModelRequestControls[K] | undefined) =>
    onDraftChange({ requestControlsValue: withRequestControl(controls, key, value) });
  const lines = modelRequestControlLines({
    ...(context ? { context } : {}),
    controls,
    modelId: draft.idValue,
    reasoningLevels: draft.reasoningLevelValuesValue,
  });

  return (
    <div className="space-y-3" data-model-request-controls="true">
      <div>
        <div className="text-ui-base text-foreground-subtle">Request controls and availability</div>
        <p className="text-ui-caption text-foreground-subtle">
          What this model accepts on this provider and what you know about its availability. Orvlet
          ships no vendor list and looks nothing up; a declaration only stops Orvlet from sending a
          setting.
        </p>
      </div>

      <div data-model-control="serviceTiers">
        <div className="mb-1 text-ui-caption text-foreground-subtle">Speeds offered</div>
        <ChoiceModelOptions
          label="Speeds offered"
          options={DECLARED_OPTIONS}
          value={controls?.serviceTiers ? "declared" : "unset"}
          onChange={(value) => setControl("serviceTiers", value === "declared" ? [...(controls?.serviceTiers ?? ["default"])] : undefined)}
        />
        {controls?.serviceTiers ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {REQUEST_SERVICE_TIERS.map((tier) => (
              <BooleanModelOption
                key={tier}
                label={TIER_LABELS[tier]}
                selected={controls.serviceTiers?.includes(tier) ?? false}
                onToggle={() => setControl("serviceTiers", toggled(controls.serviceTiers, tier, REQUEST_SERVICE_TIERS))}
              />
            ))}
          </div>
        ) : null}
      </div>

      {(
        [
          ["verbosity", "Answer length"],
          ["reasoningSummary", "Reasoning summary"],
          ["customTools", "ApplyPatch as a grammar tool (custom tools)"],
        ] as const
      ).map(([key, label]) => (
        <div key={key} data-model-control={key}>
          <div className="mb-1 text-ui-caption text-foreground-subtle">{label}</div>
          <ChoiceModelOptions
            label={label}
            options={TRISTATE_OPTIONS}
            value={tristate(controls?.[key])}
            onChange={(value) => setControl(key, fromTristate(value))}
          />
        </div>
      ))}

      <div data-model-control="nativeTools">
        <div className="mb-1 text-ui-caption text-foreground-subtle">Native tools (Responses API)</div>
        <div className="flex flex-wrap gap-2">
          {MODEL_NATIVE_TOOLS.map((tool) => (
            <BooleanModelOption
              key={tool}
              label={NATIVE_TOOL_LABELS[tool]}
              selected={controls?.nativeTools?.includes(tool) ?? false}
              onToggle={() => {
                const next = toggled(controls?.nativeTools, tool, MODEL_NATIVE_TOOLS);
                setControl("nativeTools", next.length > 0 ? next : undefined);
              }}
            />
          ))}
        </div>
      </div>

      <div data-model-control="imageDetail">
        <div className="mb-1 text-ui-caption text-foreground-subtle">Image detail values</div>
        <ChoiceModelOptions
          label="Image detail values"
          options={DECLARED_OPTIONS}
          value={controls?.imageDetail ? "declared" : "unset"}
          onChange={(value) => setControl("imageDetail", value === "declared" ? [...(controls?.imageDetail ?? ["auto"])] : undefined)}
        />
        {controls?.imageDetail ? (
          <div className="mt-2 flex flex-wrap gap-2">
            {IMAGE_DETAIL_LEVELS.map((detail) => (
              <BooleanModelOption
                key={detail}
                label={DETAIL_LABELS[detail]}
                selected={controls.imageDetail?.includes(detail) ?? false}
                onToggle={() => setControl("imageDetail", toggled(controls.imageDetail, detail, IMAGE_DETAIL_LEVELS))}
              />
            ))}
          </div>
        ) : null}
      </div>

      {promptCacheRetentionVendor(context?.baseUrl) ? (
        <div data-model-control="promptCacheRetention">
          <div className="mb-1 text-ui-caption text-foreground-subtle">Prompt cache time-to-live</div>
          <ChoiceModelOptions
            label="Prompt cache time-to-live"
            options={CACHE_TTL_OPTIONS(promptCacheRetentionVendor(context?.baseUrl))}
            value={controls?.promptCacheRetention ?? "unset"}
            onChange={(value) => setControl("promptCacheRetention", value === "unset" ? undefined : (value as "standard" | "extended"))}
          />
        </div>
      ) : null}

      <ProviderModelAvailabilityFields
        records={records}
        modelId={draft.idValue}
        {...(context ? { context } : {})}
        onChange={(lifecycleValue) => onDraftChange({ lifecycleValue })}
      />

      {lines.length > 0 ? (
        <div data-model-request-controls-summary="true">
          <div className="mb-1 text-ui-caption text-foreground-subtle">On this provider</div>
          <ul className="space-y-0.5 text-ui-caption">
            {lines.map((line) => (
              <li
                key={line.control}
                data-model-request-control-line={line.control}
                data-status={line.status}
                className={line.status === "sent" ? "text-foreground" : "text-foreground-subtle"}
              >
                <span className="font-medium">{line.label}:</span> {line.text}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
    </div>
  );
}
