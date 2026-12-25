// "On this provider": what each request control does for one model of one provider
// (specs/model-capability-lifecycle.md, "Applied and ignored settings"). Pure; computed with the
// same mapping the model adapter uses for requests, so the editor and the wire cannot disagree.

import type { ModelRequestControls } from "@orvlet/shared/model-config";
import type { ProviderCredentialSourceType, ProviderRequestOptions } from "./provider-data-schema.js";
import type { ProviderApiType } from "./provider-config.js";
import {
  describeProviderRequestOptionValue,
  mapProviderRequestOptions,
  PROVIDER_REQUEST_OPTION_VALUE_LABELS,
  type ProviderRequestOptionName,
} from "./provider-request-options.js";
import { describeModelToolWire, resolveModelToolWire } from "./model-tool-wire.js";

export type ModelRequestControlName = "reasoningLevel" | ProviderRequestOptionName | "tools";

export interface ModelRequestControlLine {
  readonly control: ModelRequestControlName;
  readonly label: string;
  /** `sent`: written into requests; `not-sent`: chosen but not sent; `not-chosen`; `info`. */
  readonly status: "sent" | "not-sent" | "not-chosen" | "info";
  readonly text: string;
}

const LABELS: Readonly<Record<ModelRequestControlName, string>> = {
  reasoningLevel: "Reasoning level",
  serviceTier: "Speed",
  verbosity: "Answer length",
  reasoningSummary: "Reasoning summary",
  imageDetail: "Image detail",
  promptCacheRetention: "Prompt cache retention",
  responseStorage: "Response storage",
  responsesTransport: "Responses transport",
  tools: "Tools on the wire",
};

const CONDITIONS: Partial<Record<ProviderRequestOptionName, string>> = {
  reasoningSummary: "Sent when the request carries a reasoning level",
  imageDetail: "Sent on image inputs",
  promptCacheRetention: "Sent when the request carries a prompt cache mark",
};

function declaredValues(option: ProviderRequestOptionName, controls: ModelRequestControls | null | undefined): string | undefined {
  const values =
    option === "serviceTier" ? controls?.serviceTiers : option === "imageDetail" ? controls?.imageDetail : undefined;
  if (!values) return undefined;
  const labels = PROVIDER_REQUEST_OPTION_VALUE_LABELS[option] as Record<string, string>;
  return values.length === 0 ? "none" : values.map((value) => labels[value] ?? value).join(", ");
}

/**
 * One line per control for a model of a provider: the reasoning levels it offers, each request
 * option as the request mapping treats it, and how ApplyPatch and Bash travel.
 */
export function describeModelRequestControls(input: {
  readonly apiType: ProviderApiType;
  readonly credentialSourceType?: ProviderCredentialSourceType;
  readonly baseUrl?: string | null;
  readonly options?: ProviderRequestOptions | null;
  readonly modelControls?: ModelRequestControls | null;
  readonly modelId?: string;
  readonly reasoningLevels?: readonly string[];
}): readonly ModelRequestControlLine[] {
  const lines: ModelRequestControlLine[] = [];
  const levels = (input.reasoningLevels ?? []).filter((level) => level !== "default");
  lines.push({
    control: "reasoningLevel",
    label: LABELS.reasoningLevel,
    status: "info",
    text:
      levels.length > 0
        ? `Levels offered: ${levels.join(", ")}. Each request sends what this model's option map writes for the chosen level.`
        : "No reasoning levels: requests use the model's default.",
  });
  const mapping = mapProviderRequestOptions({
    apiType: input.apiType,
    ...(input.credentialSourceType ? { credentialSourceType: input.credentialSourceType } : {}),
    ...(input.baseUrl === undefined ? {} : { baseUrl: input.baseUrl }),
    options: input.options ?? null,
    ...(input.modelControls ? { modelControls: input.modelControls } : {}),
    ...(input.modelId ? { modelId: input.modelId } : {}),
  });
  for (const option of ["serviceTier", "verbosity", "reasoningSummary", "imageDetail", "promptCacheRetention"] as const) {
    const chosen =
      option === "promptCacheRetention"
        ? (input.modelControls?.promptCacheRetention ?? input.options?.promptCacheRetention)
        : input.options?.[option];
    const declared = declaredValues(option, input.modelControls);
    if (!chosen) {
      lines.push({
        control: option,
        label: LABELS[option],
        status: "not-chosen",
        text: `Not chosen on this provider or model.${declared ? ` This model offers: ${declared}.` : ""}`,
      });
      continue;
    }
    const ignored = mapping.ignored.find((item) => item.option === option);
    if (ignored) {
      lines.push({ control: option, label: LABELS[option], status: "not-sent", text: `${describeProviderRequestOptionValue(option, chosen)}. ${ignored.message}` });
      continue;
    }
    const field = mapping.fields.find((item) => item.option === option);
    if (!field) continue;
    const condition = field.target === "anthropic-cache-marks" || option !== "promptCacheRetention" ? CONDITIONS[option] : undefined;
    const where =
      field.target === "anthropic-cache-marks"
        ? `each cache_control mark's ${field.path.join(".")}`
        : field.target
          ? `each image part's ${field.path.join(".")}`
          : field.path.join(".");
    lines.push({
      control: option,
      label: LABELS[option],
      status: "sent",
      text: `${describeProviderRequestOptionValue(option, chosen)}. ${condition ? `${condition}: ` : "Sent: "}${where} = ${field.value}.`,
    });
  }
  const toolWire = resolveModelToolWire({
    apiType: input.apiType,
    ...(input.credentialSourceType ? { credentialSourceType: input.credentialSourceType } : {}),
    ...(input.modelControls ? { modelControls: input.modelControls } : {}),
  });
  lines.push({
    control: "tools",
    label: LABELS.tools,
    status: toolWire.applyPatch !== "function" || toolWire.shell !== "function" ? "sent" : toolWire.notes.length > 0 ? "not-sent" : "info",
    text: describeModelToolWire(toolWire).join(" "),
  });
  return lines;
}

/**
 * The task speeds a model can be sent on a provider: the API format's own speeds, narrowed to the
 * model's declaration when it has one (specs/session-fast-mode.md).
 */
export function modelOffersServiceTier(
  tier: NonNullable<ProviderRequestOptions["serviceTier"]>,
  controls: ModelRequestControls | null | undefined,
): boolean {
  return !controls?.serviceTiers || (controls.serviceTiers as readonly string[]).includes(tier);
}
