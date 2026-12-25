// Provider surfaces and model availability records (specs/model-capability-lifecycle.md). Pure:
// the facts come from the provider's configuration and the user's own model settings; nothing is
// fetched, shipped or inferred from a model or family name.

import type {
  ModelLifecycleRecord,
  ModelLifecycleStage,
  ModelSurface,
} from "@orvlet/shared/model-config";
import type { ProviderCredentialSourceType } from "./provider-data-schema.js";
import { isLocalNetworkProviderBaseUrl } from "./provider-response-timeout.js";

export const MODEL_SURFACE_LABELS: Readonly<Record<ModelSurface, string>> = {
  api: "the API",
  "cloud-marketplace": "a cloud marketplace",
  chatgpt: "the ChatGPT app",
  local: "this Mac or the local network",
};

/** Short labels for selects and badges. */
export const MODEL_SURFACE_SHORT_LABELS: Readonly<Record<ModelSurface, string>> = {
  api: "API",
  "cloud-marketplace": "Cloud marketplace",
  chatgpt: "ChatGPT app",
  local: "This Mac or local network",
};

export const MODEL_LIFECYCLE_STAGE_LABELS: Readonly<Record<ModelLifecycleStage, string>> = {
  planned: "Planned",
  preview: "Preview",
  current: "Current",
  deprecated: "Deprecated",
  retired: "Retired",
};

const AZURE_HOST = /(?:^|\.)(?:openai\.azure\.com|services\.ai\.azure\.com|cognitiveservices\.azure\.com)$/iu;

/**
 * The surface a provider's requests reach, from its configuration only: an endpoint on this Mac or
 * the local network is `local`; Bedrock, Vertex AI and Azure endpoints are `cloud-marketplace`;
 * every other cloud endpoint is `api`. No configured provider is the ChatGPT app.
 */
export function resolveProviderSurface(input: {
  readonly baseUrl?: string | null;
  readonly credentialSourceType?: ProviderCredentialSourceType | null;
}): Exclude<ModelSurface, "chatgpt"> {
  if (isLocalNetworkProviderBaseUrl(input.baseUrl)) return "local";
  if (input.credentialSourceType === "aws" || input.credentialSourceType === "google-adc") {
    return "cloud-marketplace";
  }
  if (input.baseUrl) {
    try {
      if (AZURE_HOST.test(new URL(input.baseUrl).hostname)) return "cloud-marketplace";
    } catch {
      // An invalid URL is not a marketplace endpoint.
    }
  }
  return "api";
}

export interface ResolvedModelLifecycleRecord extends ModelLifecycleRecord {
  /** The stage in effect today: a deprecated record whose date has passed is retired. */
  readonly effectiveStage: ModelLifecycleStage;
  /** Access through a trial, credits, a promotion or a partnership ended on `accessEnds`. */
  readonly accessEnded: boolean;
}

export interface ModelLifecycleResolution {
  /** The record of the provider's own surface, when there is one. */
  readonly current?: ResolvedModelLifecycleRecord;
  /** Records of other surfaces: shown, never applied to this provider's model. */
  readonly elsewhere: readonly ResolvedModelLifecycleRecord[];
}

/** Today's date as `YYYY-MM-DD` in UTC. */
export function todayIsoDate(now: Date = new Date()): string {
  return now.toISOString().slice(0, 10);
}

function resolveRecord(record: ModelLifecycleRecord, today: string): ResolvedModelLifecycleRecord {
  const effectiveStage =
    record.stage === "deprecated" && record.date !== undefined && record.date <= today
      ? "retired"
      : record.stage;
  const accessEnded = record.accessEnds !== undefined && record.accessEnds <= today;
  return { ...record, effectiveStage, accessEnded };
}

/**
 * Splits a model's availability records into the one of the provider's surface and the others.
 * A record of another surface never changes the provider's model: a ChatGPT retirement does not
 * retire the same model id on an API provider or on this Mac.
 */
export function resolveModelLifecycle(input: {
  readonly records?: readonly ModelLifecycleRecord[] | null;
  readonly surface: ModelSurface;
  readonly today?: string;
}): ModelLifecycleResolution {
  const today = input.today ?? todayIsoDate();
  const records = input.records ?? [];
  let current: ResolvedModelLifecycleRecord | undefined;
  const elsewhere: ResolvedModelLifecycleRecord[] = [];
  for (const record of records) {
    const resolved = resolveRecord(record, today);
    if (record.surface === input.surface && current === undefined) current = resolved;
    else elsewhere.push(resolved);
  }
  return { ...(current ? { current } : {}), elsewhere };
}

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** `2026-11-01` → `Nov 1, 2026` (English, timezone independent). */
export function formatLifecycleDate(date: string): string {
  const [year, month, day] = date.split("-").map((part) => Number(part));
  if (!year || !month || !day || month < 1 || month > 12) return date;
  return `${MONTHS[month - 1]} ${day}, ${year}`;
}

/**
 * A short badge for the record of the provider's own surface, or undefined when the model needs
 * none (current, unrestricted, or no record).
 */
export function modelLifecycleBadge(resolution: ModelLifecycleResolution): string | undefined {
  const record = resolution.current;
  if (!record) return undefined;
  // Ended access outranks the stage: an expired trial or partnership is not available, whatever
  // the model's stage is for other accounts.
  if (record.accessEnded && record.accessEnds) return `Access ended ${formatLifecycleDate(record.accessEnds)}`;
  const restricted = record.restricted === true ? "Restricted access" : undefined;
  let stage: string | undefined;
  switch (record.effectiveStage) {
    case "planned":
      stage = record.date ? `Planned for ${formatLifecycleDate(record.date)}` : "Planned";
      break;
    case "preview":
      stage = "Preview";
      break;
    case "deprecated":
      stage = record.date ? `Shuts down ${formatLifecycleDate(record.date)}` : "Deprecated";
      break;
    case "retired":
      stage = "Retired";
      break;
    case "current":
      stage = undefined;
      break;
  }
  if (stage && restricted) return `${stage} · ${restricted}`;
  return stage ?? restricted;
}

/** One sentence about a record, for the model editor and error messages. */
export function describeModelLifecycleRecord(record: ResolvedModelLifecycleRecord): string {
  const where = MODEL_SURFACE_LABELS[record.surface];
  const date = record.date ? formatLifecycleDate(record.date) : undefined;
  let sentence: string;
  switch (record.effectiveStage) {
    case "planned":
      sentence = date ? `Planned on ${where} for ${date}.` : `Planned on ${where}; not available yet.`;
      break;
    case "preview":
      sentence = date ? `Preview on ${where} since ${date}.` : `Preview on ${where}.`;
      break;
    case "current":
      sentence = date ? `Available on ${where} since ${date}.` : `Available on ${where}.`;
      break;
    case "deprecated":
      sentence = date ? `Deprecated on ${where}; shuts down ${date}.` : `Deprecated on ${where}.`;
      break;
    case "retired":
      sentence = date ? `Retired on ${where} since ${date}.` : `Retired on ${where}.`;
      break;
  }
  const restricted = record.restricted === true ? `${sentence} Access is restricted to entitled accounts.` : sentence;
  if (!record.accessEnds) return restricted;
  const ends = formatLifecycleDate(record.accessEnds);
  return record.accessEnded
    ? `${restricted} Access through a trial, credits or a partnership ended on ${ends}; it is not available on ${where} for this account.`
    : `${restricted} Access through a trial, credits or a partnership ends on ${ends}.`;
}
